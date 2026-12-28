// Claude Code hook (UserPromptSubmit / PostToolUse) that attaches pending
// peer mail to the first model request and to tool results. The session
// identity comes from the gateway-injected `--thread` for gateway-managed
// Claude sessions, or from the Claude Desktop host session for desktop
// sessions; never from prompt text or cwd.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const THREAD = /^(?:claude|claude-desktop)-[A-Za-z0-9-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function argThread(argv) {
  const index = argv.indexOf('--thread');
  return index >= 0 ? String(argv[index + 1] || '').trim() : '';
}

function desktopThreadFromEnv(env) {
  const match = /^local_([0-9a-f-]{36})$/i.exec(String(env.CLAUDE_CODE_HOST_SESSION_ID || '').trim());
  return match && UUID.test(match[1]) ? `claude-desktop-${match[1].toLowerCase()}` : '';
}

// Gateway-launched Claude sessions inherit the thread binding from the ACP
// child env, so the user-level hook (which has no --thread) resolves the same
// thread as the per-session hook injected for that session.
function gatewayThreadFromEnv(env) {
  const value = String(env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID || '').trim();
  return THREAD.test(value) ? value : '';
}

// The hook stdin carries the Claude Code session id (the same cliSessionId
// the desktop stores in its local_<uuid>.json metadata). Resolve the desktop
// thread id from that mapping only for known desktop sessions.
function threadFromDesktopMeta(sessionId, env) {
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
            if (meta?.cliSessionId === sessionId) return `claude-desktop-${file.slice('local_'.length, -'.json'.length).toLowerCase()}`;
          } catch { /* unreadable metadata is not this hook's concern */ }
        }
      }
    }
  }
  return '';
}

async function hasPendingMail(file, childId) {
  if (!fs.existsSync(file)) return false;
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return Boolean(db.prepare(`SELECT 1 FROM peer_messages WHERE targetChildId=? AND state='inboxed'
        AND deliveryMode='mailbox' AND injectedAt IS NULL AND wokenAt IS NULL AND readAt IS NULL
        AND (expiresAt IS NULL OR expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now')) LIMIT 1`).get(childId));
  } finally { db.close(); }
}

async function main() {
  const payload = readPayload();
  if (!payload || typeof payload !== 'object') return;
  const event = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : '';
  if (event !== 'UserPromptSubmit' && event !== 'PostToolUse') return;
  let childId = argThread(process.argv);
  if (!THREAD.test(childId)) childId = desktopThreadFromEnv(process.env) || gatewayThreadFromEnv(process.env) || threadFromDesktopMeta(payload.session_id, process.env);
  if (!childId || !THREAD.test(childId)) return;
  const file = path.join(process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control'), 'cross-harness.sqlite');
  if (!await hasPendingMail(file, childId)) return;
  const [{PeerProofStore}, {requestGateway}] = await Promise.all([
    import('../dist/services/peerProofStore.js'), import('./cross-harness-gateway.mjs'),
  ]);
  const store = new PeerProofStore(file);
  let proof;
  try { proof = store.issue(childId); } finally { store.close(); }
  const headers = {'x-peer-session-proof': proof};
  const mail = await requestGateway('POST', '/api/cross-harness/peer/resume', {childId}, 350, undefined, headers);
  if (!mail?.text || !mail?.claim) return;
  const output = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: '以下是同事消息，沿用现有权限。\n' + mail.text,
    },
  });
  await new Promise((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
  await requestGateway('POST', '/api/cross-harness/peer/injected', {childId, claim: mail.claim}, 250, undefined, headers).catch(() => {});
}

main().catch(() => { /* never block the user's turn */ });
