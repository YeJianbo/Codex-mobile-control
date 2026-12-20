// Full-stack acceptance test: real Gateway (dist/index.js) + real LocalConsole
// (components/local-console/src/server.mjs) + real AgentHost (dist/agentHost.js)
// over TCP IPC, using only lightweight AGY CLI/ACP fixture binaries for model
// responses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WebSocket} from 'ws';
import {agentHostInfoPath} from '../src/services/agentHostProtocol.js';

const serverRoot = path.resolve(import.meta.dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function writeCmdFixture(dir, name, jsBody) {
  const jsFile = path.join(dir, `${name}.mjs`);
  const cmdFile = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(jsFile, jsBody, 'utf8');
  fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
  return cmdFile;
}

function readFixtureLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function killPid(pid) {
  if (!pid || !Number.isInteger(pid)) return;
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill(); } catch { resolve(); }
  });
}

function stopLiveAgentHost(cmcHome) {
  const files = fs.existsSync(cmcHome) ? fs.readdirSync(cmcHome) : [];
  for (const name of files) {
    if (/^agent-host.*\.json$/.test(name)) {
      try {
        const info = JSON.parse(fs.readFileSync(path.join(cmcHome, name), 'utf8'));
        killPid(info?.pid);
      } catch {}
      fs.rmSync(path.join(cmcHome, name), {force: true});
    } else if (/^agent-host.*\.lock$/.test(name)) {
      fs.rmSync(path.join(cmcHome, name), {force: true});
    }
  }
}

async function waitHealthy(origin, child, getStderr, token) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw Error(`Gateway exited early (${child.exitCode}): ${getStderr()}`);
    }
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) {
        const wsReady = await new Promise((resolve) => {
          const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, {headers: {Authorization: `Bearer ${token}`}});
          ws.once('open', () => { ws.close(); resolve(true); });
          ws.once('error', () => resolve(false));
          setTimeout(() => { try { ws.terminate(); } catch {} resolve(false); }, 1_000);
        });
        if (wsReady) return;
      }
    } catch {}
    await new Promise((done) => setTimeout(done, 200));
  }
  throw Error(`Gateway did not become healthy in time: ${getStderr()}`);
}

test('full-stack hidden workflow continuation covers coordinator, web /chat, cold ACP/CLI resume, legacy migration, peer round-trip, and negative boundaries', {timeout: 180_000}, async (t) => {
  const distIndex = path.join(serverRoot, 'dist', 'index.js');
  assert.ok(fs.existsSync(distIndex), 'dist/index.js must be built before running full-stack acceptance');

  const prevCmcHome = process.env.CODEX_MOBILE_CONTROL_HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevConsolePort = process.env.LOCAL_CONSOLE_UI_PORT;
  const prevRelayPort = process.env.LOCAL_RELAY_PORT;
  const prevAgyBin = process.env.CODEX_MOBILE_CONTROL_AGY_BIN;
  const prevAgyAcpBin = process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-hidden-e2e-'));
  const cmcHome = path.join(tempRoot, 'cmc-home');
  const codexHome = path.join(tempRoot, 'codex-home');
  const projectDir = path.join(tempRoot, 'project-main');
  const otherProjectDir = path.join(tempRoot, 'project-untrusted');
  const binDir = path.join(tempRoot, 'bin');
  const fixtureLog = path.join(tempRoot, 'fixture-log.jsonl');
  const acpStateFile = path.join(tempRoot, 'acp-state.json');
  const cliStateFile = path.join(tempRoot, 'cli-state.json');
  for (const dir of [cmcHome, codexHome, projectDir, otherProjectDir, binDir]) {
    fs.mkdirSync(dir, {recursive: true});
  }

  const agyCliCmd = writeCmdFixture(binDir, 'agy-cli-fixture', `
import fs from 'node:fs';
import {createInterface} from 'node:readline';

const args = process.argv.slice(2);
const logFile = process.env.FIXTURE_LOG;
const stateFile = process.env.CLI_STATE_FILE;
const append = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');

if (args[0] === 'models') {
  process.stdout.write('gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\ngemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n');
  process.exit(0);
}

const convIndex = args.indexOf('--conversation');
let sessionId = convIndex >= 0 ? args[convIndex + 1] : '';
if (!sessionId) {
  let seq = 0;
  try { seq = JSON.parse(fs.readFileSync(stateFile, 'utf8')).seq || 0; } catch {}
  seq += 1;
  fs.writeFileSync(stateFile, JSON.stringify({seq}), 'utf8');
  sessionId = 'agy-cli-native-' + seq;
}

let turnSeq = 0;
const rl = createInterface({input: process.stdin});
for await (const line of rl) {
  if (!line.trim()) continue;
  let parsed;
  try { parsed = JSON.parse(line); } catch { continue; }
  turnSeq += 1;
  const text = typeof parsed?.message?.content === 'string'
    ? parsed.message.content
    : String(parsed?.message?.content?.[0]?.text || '');
  append({
    kind: 'cli',
    pid: process.pid,
    turnSeq,
    argv: args,
    conversationArg: convIndex >= 0 ? args[convIndex + 1] : null,
    sessionId,
    cwd: process.cwd(),
    parentEnv: process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID || null,
    text,
  });
  if (turnSeq === 1) {
    process.stdout.write(JSON.stringify({event: 'init', conversation_id: sessionId}) + '\\n');
  }
  const reply = text.includes('CLI第二轮') ? 'CLI 续轮完成：已保持同一原生会话' : 'CLI 首轮完成';
  process.stdout.write(JSON.stringify({event: 'step_update', step_update: {step_type: 'agent_response', step_index: turnSeq, text_delta: reply}}) + '\\n');
  process.stdout.write(JSON.stringify({event: 'result', result: {status: 'SUCCESS', conversation_id: sessionId, response: reply}}) + '\\n');
}
`);

  const agyAcpCmd = writeCmdFixture(binDir, 'agy-acp-fixture', `
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const logFile = process.env.FIXTURE_LOG;
const stateFile = process.env.ACP_STATE_FILE;
const append = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');

function nextSessionId() {
  let state = {seq: 0, sessions: {}};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  state.seq = (state.seq || 0) + 1;
  const id = 'acp-native-' + state.seq;
  state.sessions[id] = {createdAt: Date.now()};
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  return id;
}

async function sendPeerMessageOverMcp(mcpServer, textToPeer, reply = false) {
  const env = {...process.env};
  for (const item of mcpServer.env || []) {
    if (item && item.name) env[item.name] = item.value;
  }
  const child = spawn(mcpServer.command, mcpServer.args || [], {
    cwd: process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let seq = 0;
  const pending = new Map();
  const rl = createInterface({input: child.stdout});
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, {resolve, reject});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\\n');
  });
  try {
    await call('initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fixture', version: '1.0'}});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized', params: {}}) + '\\n');
    let address;
    if (reply) {
      const history = await call('tools/call', {name: 'cross_harness_peer_history', arguments: {}});
      const ask = JSON.parse(history.content[0].text).messages.find((m) =>
        m.direction === 'incoming' && m.kind === 'ask' && m.text === 'PEER_WAKEUP_BODY');
      if (!ask) throw Error('workflow ask missing from peer history');
      address = {targetTaskId: ask.senderTaskId, kind: 'reply', replyTo: ask.messageId};
    } else {
      const targets = await call('tools/call', {name: 'cross_harness_peers', arguments: {}});
      const target = JSON.parse(targets.content[0].text).targets[0];
      if (!target) throw Error('no peer target found');
      address = {targetTaskId: target.taskId, kind: 'ask'};
    }
    const sendRes = await call('tools/call', {
      name: 'cross_harness_peer_send',
      arguments: {...address, text: textToPeer, clientRequestId: 'peer-msg-' + Date.now()},
    });
    if (sendRes.isError) throw Error(sendRes.content[0].text);
    return JSON.parse(sendRes.content[0].text);
  } finally {
    try { child.kill(); } catch {}
  }
}

const sessions = new Map();
const rl = createInterface({input: process.stdin});
const write = (obj) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...obj}) + '\\n');
const modelList = [{modelId: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen'}];
const configOptions = [
  {id: 'mode', category: 'mode', currentValue: 'ask', options: [
    {value: 'ask', name: 'Ask'},
    {value: 'plan', name: 'Plan'},
    {value: 'auto', name: 'Auto'},
    {value: 'bypassPermissions', name: 'Full'},
  ]},
  {id: 'effort', category: 'thought_level', currentValue: 'medium', options: [
    {value: 'low', name: 'Low'},
    {value: 'medium', name: 'Medium'},
    {value: 'high', name: 'High'},
  ]},
];

for await (const line of rl) {
  if (!line.trim()) continue;
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (msg.method === 'initialize') {
    write({id: msg.id, result: {protocolVersion: 1, agentCapabilities: {loadSession: true, sessionCapabilities: {resume: {}}}, agentInfo: {name: 'agy-fixture', version: '1.0.0'}}});
  } else if (msg.method === 'session/new') {
    const sessionId = nextSessionId();
    sessions.set(sessionId, {cwd: msg.params?.cwd, mcpServers: msg.params?.mcpServers || []});
    append({
      kind: 'acp',
      pid: process.pid,
      method: 'session/new',
      sessionId,
      cwd: msg.params?.cwd,
      mcpServers: msg.params?.mcpServers || [],
      parentEnv: process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID || null,
    });
    write({id: msg.id, result: {sessionId, models: {availableModels: modelList, currentModelId: 'gemini-4-hydrogen'}, configOptions}});
  } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
    const sessionId = msg.params?.sessionId;
    sessions.set(sessionId, {cwd: msg.params?.cwd, mcpServers: msg.params?.mcpServers || []});
    append({
      kind: 'acp',
      pid: process.pid,
      method: msg.method,
      sessionId,
      cwd: msg.params?.cwd,
      mcpServers: msg.params?.mcpServers || [],
      parentEnv: process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID || null,
    });
    write({id: msg.id, result: {sessionId, models: {availableModels: modelList, currentModelId: 'gemini-4-hydrogen'}, configOptions}});
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    write({id: msg.id, result: {configOptions}});
  } else if (msg.method === 'session/prompt') {
    const sessionId = msg.params?.sessionId;
    const text = (msg.params?.prompt || []).map((b) => b.text || '').join('\\n');
    const info = sessions.get(sessionId) || {mcpServers: []};
    append({
      kind: 'acp',
      pid: process.pid,
      method: 'session/prompt',
      sessionId,
      cwd: info.cwd || process.cwd(),
      mcpServers: info.mcpServers || [],
      text,
    });
    let replyText = 'ACP 回复：收到';
    if (text.includes('请现在根据当前对话生成工作流')) {
      replyText = JSON.stringify({
        title: '全链路验收工作流',
        goal: '验证真实续轮与 peer',
        steps: [
          {id: 's1', title: '第一步', instruction: 'STEP_ONE_READY'},
          {id: 's2', title: '第二步', instruction: 'STEP_TWO_SEND_PEER [PEER_SEND_NOW]'},
        ],
      });
    } else if (text.includes('[PEER_SEND_NOW]') && info.mcpServers.length > 0) {
      const sent = await sendPeerMessageOverMcp(info.mcpServers[0], 'PEER_WAKEUP_BODY');
      replyText = 'PEER_SENT:' + JSON.stringify(sent);
    } else if (text.includes('PEER_WAKEUP_BODY')) {
      await sendPeerMessageOverMcp(info.mcpServers[0], 'STEP_ONE_PEER_REPLIED', true);
      replyText = 'STEP_ONE_PEER_REPLIED';
    } else if (text.includes('冷恢复第三轮')) {
      replyText = 'ACP_COLD_RESUMED_OK';
    } else if (text.includes('旧记录迁移续轮')) {
      replyText = 'ACP_LEGACY_MIGRATED_OK';
    }
    write({method: 'session/update', params: {sessionId, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: replyText}}}});
    write({id: msg.id, result: {stopReason: 'end_turn'}});
  }
}
`);

  const gwPort = await freePort();
  const consolePort = await freePort();
  const relayPort = await freePort();
  const gwToken = 'e2e-gateway-token-' + randomUUID().slice(0, 8);
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const consoleOrigin = `http://127.0.0.1:${consolePort}`;

  const localConsoleDir = path.join(codexHome, 'codexmate', 'local-console');
  fs.mkdirSync(localConsoleDir, {recursive: true});
  fs.writeFileSync(path.join(localConsoleDir, 'model-catalog.json'), JSON.stringify({
    models: [{
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1 Sol',
      visibility: 'list',
      supported_in_api: true,
      context_window: 200000,
      supported_reasoning_levels: [{effort: 'high', description: 'High'}],
      default_reasoning_level: 'high',
    }],
  }, null, 2));

  fs.writeFileSync(path.join(cmcHome, 'server.json'), JSON.stringify({
    host: '127.0.0.1',
    port: gwPort,
    token: gwToken,
    projectRoots: [projectDir],
    harnesses: {antigravity: true},
    https: {enabled: false},
  }, null, 2));

  process.env.CODEX_MOBILE_CONTROL_HOME = cmcHome;
  process.env.CODEX_HOME = codexHome;
  process.env.LOCAL_CONSOLE_UI_PORT = String(consolePort);
  process.env.LOCAL_RELAY_PORT = String(relayPort);
  process.env.CODEX_MOBILE_CONTROL_AGY_BIN = agyCliCmd;
  process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN = agyAcpCmd;

  const {StateStore} = await import('../src/services/stateStore.js');
  const {createServer: createConsoleServer} = await import('../../components/local-console/src/server.mjs');

  const gwEnv = {
    ...process.env,
    CODEX_MOBILE_CONTROL_HOME: cmcHome,
    CODEX_HOME: codexHome,
    LOCAL_CONSOLE_UI_PORT: String(consolePort),
    LOCAL_RELAY_PORT: String(relayPort),
    CODEX_MOBILE_CONTROL_AGENTS: 'antigravity',
    CODEX_MOBILE_CONTROL_AGY_BIN: agyCliCmd,
    CODEX_MOBILE_CONTROL_AGY_ACP_BIN: agyAcpCmd,
    FIXTURE_LOG: fixtureLog,
    ACP_STATE_FILE: acpStateFile,
    CLI_STATE_FILE: cliStateFile,
  };

  let gwChild = null;
  let gwStderr = '';
  const startGateway = async () => {
    gwStderr = '';
    gwChild = spawn(process.execPath, [distIndex], {
      cwd: serverRoot,
      env: gwEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    gwChild.stderr.setEncoding('utf8');
    gwChild.stderr.on('data', (chunk) => { gwStderr += chunk; });
    await waitHealthy(gwOrigin, gwChild, () => gwStderr.slice(-1200), gwToken);
  };

  const consoleCtx = createConsoleServer({home: codexHome, port: consolePort, relayPort});
  await new Promise((resolve) => consoleCtx.server.listen(consolePort, '127.0.0.1', resolve));
  const localToken = fs.readFileSync(path.join(localConsoleDir, '.local-token'), 'utf8').trim();
  let browser;

  t.after(async () => {
    await browser?.close().catch(() => {});
    await new Promise((resolve) => consoleCtx.server.close(resolve));
    await stopChild(gwChild);
    stopLiveAgentHost(cmcHome);
    if (prevCmcHome === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME = prevCmcHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevConsolePort === undefined) delete process.env.LOCAL_CONSOLE_UI_PORT;
    else process.env.LOCAL_CONSOLE_UI_PORT = prevConsolePort;
    if (prevRelayPort === undefined) delete process.env.LOCAL_RELAY_PORT;
    else process.env.LOCAL_RELAY_PORT = prevRelayPort;
    if (prevAgyBin === undefined) delete process.env.CODEX_MOBILE_CONTROL_AGY_BIN;
    else process.env.CODEX_MOBILE_CONTROL_AGY_BIN = prevAgyBin;
    if (prevAgyAcpBin === undefined) delete process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
    else process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN = prevAgyAcpBin;
    // Let console close handlers and child exits release SQLite handles between retries.
    await fs.promises.rm(tempRoot, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });

  await startGateway();

  const consoleApi = async (route, body) => {
    const res = await fetch(`${consoleOrigin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-local-token': localToken,
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    return {status: res.status, data};
  };

  const gwApi = async (route, body) => {
    const res = await fetch(`${gwOrigin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${gwToken}`,
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    return {status: res.status, data};
  };

  // A complete-looking streaming message can precede end_turn and persistence.
  const waitForSettledChat = async (workflowId, received) => {
    let status;
    for (let i = 0; i < 80; i++) {
      const chat = await consoleApi('/api/workflow-studio/chat?workflowId=' + encodeURIComponent(workflowId));
      assert.equal(chat.status, 200, chat.data?.error);
      status = chat.data.status;
      if ((status === 'completed' || status === 'idle') && received(chat.data)) return;
      if (status === 'failed' || status === 'interrupted') break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.fail('Expected a settled workflow reply before continuing, last status=' + status);
  };

  const bootCheck = await consoleApi('/api/workflow-studio/bootstrap');
  assert.equal(bootCheck.status, 200, JSON.stringify(bootCheck));

  // 1. Web /chat real-browser flow: create ACP coordinator workflow, turn 1, auto-advance to turn 2 (generate), then cold restart & turn 3.
  const {chromium} = await import('playwright');
  browser = await chromium.launch({channel: 'chrome', headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 960}});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(consoleOrigin + '/#workflows');
  await page.locator('[data-workflow-studio]').waitFor({state: 'attached', timeout: 10_000});
  await page.locator('[data-wf-create-form]').waitFor({state: 'visible', timeout: 20_000}).catch(async (err) => {
    const html = await page.locator('[data-workflow-studio]').innerHTML().catch(() => '');
    throw Error(`${err.message}\nstudioHTML=${html.slice(0, 600)}\npageErrors=${JSON.stringify(pageErrors)}`);
  });

  const acpModel = 'antigravity::acp/gemini-4-hydrogen';
  await page.locator(`[data-wf-model-for="wf-create-coordinator"] option[value="${acpModel}"]`).waitFor({state: 'attached', timeout: 20_000});
  await page.locator('[data-wf-model-for="wf-create-coordinator"]').selectOption(acpModel);
  await page.locator('[data-wf-model-for="wf-create-executor"]').selectOption(acpModel);
  await page.locator('[data-wf-create-form] button[type="submit"]').click();

  await page.locator('[data-wf-chat-form] textarea').waitFor({state: 'visible', timeout: 15_000});
  await page.locator('[data-wf-chat-form] textarea').fill('网页首轮规划：搭建双步流程');
  await page.locator('[data-wf-chat-form] button[type="submit"]').click();

  // Wait for first reply to appear and generate button to become enabled automatically (idle after turn 1).
  await page.locator('[data-wf-thread]').getByText('ACP 回复：收到').waitFor({timeout: 15_000}).catch(async (err) => {
    const fb = await page.locator('[data-wf-chat-feedback]').textContent().catch(() => '');
    const thr = await page.locator('[data-wf-thread]').innerHTML().catch(() => '');
    const logs = readFixtureLog(fixtureLog);
    throw Error(`${err.message}\nfeedback=${fb}\nthread=${thr.slice(0, 600)}\nfixtureLogs=${JSON.stringify(logs)}\ngwStderr=${gwStderr.slice(-800)}`);
  });
  const generateBtn = page.locator('[data-wf-generate]');
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-wf-generate]');
    return el && !el.disabled;
  }, {timeout: 20_000});

  // Auto-advance to turn 2 in web /chat via "生成工作流".
  await generateBtn.click();
  await page.locator('[data-wf-apply]').waitFor({state: 'visible', timeout: 30_000});
  assert.deepEqual(pageErrors, []);
  await browser.close();
  browser = null;

  const listWf = await consoleApi('/api/workflow-studio/workflows');
  assert.equal(listWf.status, 200);
  const wfAcp = listWf.data.workflows[0];
  assert.ok(wfAcp.coordinator.threadId, 'persisted coordinator_thread_id exists');
  const coordThreadId = wfAcp.coordinator.threadId;

  const sameCwd = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
  await waitForSettledChat(wfAcp.id, (chat) => chat.plan?.steps.length === 2);
  const logAfterTurn2 = readFixtureLog(fixtureLog);
  const acpNewsCoord = logAfterTurn2.filter((e) => e.kind === 'acp' && e.method === 'session/new' && sameCwd(e.cwd, projectDir));
  assert.equal(acpNewsCoord.length, 1);
  const coordNativeSessionId = acpNewsCoord[0].sessionId;
  const acpPromptsCoord = logAfterTurn2.filter((e) => e.kind === 'acp' && e.method === 'session/prompt' && e.sessionId === coordNativeSessionId);
  assert.equal(acpPromptsCoord.length, 2, 'two real ACP session/prompt transport requests sent with same native sessionId');
  for (const entry of logAfterTurn2.filter((e) => e.kind === 'acp')) {
    assert.equal(entry.mcpServers.length, 0, 'planning coordinator never mounts peer MCP');
  }

  // Restart Gateway and kill AgentHost to force cold continuation on turn 3 -> verifies session/load|session/resume + same sessionId.
  await stopChild(gwChild);
  stopLiveAgentHost(cmcHome);
  await startGateway();

  const turn3Res = await consoleApi('/api/workflow-studio/workflows/chat', {
    workflowId: wfAcp.id,
    requestId: 'wf-cold-turn-3-' + randomUUID().slice(0, 8),
    text: '冷恢复第三轮',
  });
  assert.equal(turn3Res.status, 202, turn3Res.data?.error || turn3Res.data?.message);
  assert.equal(turn3Res.data.threadId, coordThreadId);
  await waitForSettledChat(wfAcp.id, (chat) => chat.messages.some((m) => m.text.includes('ACP_COLD_RESUMED_OK')));
  const logAfterCold = readFixtureLog(fixtureLog);
  const coldResume = logAfterCold.find((e) => e.kind === 'acp' && (e.method === 'session/load' || e.method === 'session/resume') && e.sessionId === coordNativeSessionId);
  assert.ok(coldResume, 'cold restart must issue real ACP session/load or session/resume transport with the same native sessionId');
  assert.equal(coldResume.mcpServers.length, 0, 'cold coordinator resume keeps peer MCP detached');
  const thirdPrompt = logAfterCold.find((e) => e.kind === 'acp' && e.method === 'session/prompt' && e.sessionId === coordNativeSessionId && e.text.includes('冷恢复第三轮'));
  assert.ok(thirdPrompt, 'third real ACP transport prompt executed on same native sessionId');

  // 2. Native AGY CLI coordinator turn 1 -> turn 2 (--conversation <sameNativeSessionId>).
  const cliModel = 'antigravity::gemini-4-hydrogen';
  const cliWfRes = await consoleApi('/api/workflow-studio/workflows/new', {
    title: 'CLI 规划',
    projectPath: projectDir,
    coordinatorModel: cliModel,
    executorModel: acpModel,
  });
  assert.equal(cliWfRes.status, 201);
  const wfCli = cliWfRes.data;
  const cliTurn1 = await consoleApi('/api/workflow-studio/workflows/chat', {
    workflowId: wfCli.id,
    requestId: 'wf-cli-1-' + randomUUID().slice(0, 8),
    text: 'CLI 首轮',
  });
  assert.equal(cliTurn1.status, 202, JSON.stringify(cliTurn1));
  await waitForSettledChat(wfCli.id, (chat) => chat.messages.some((m) => m.text.includes('CLI 首轮完成')));
  // Force cold continuation on CLI turn 2 as well so we observe a second process spawned with --conversation <sessionId>.
  await stopChild(gwChild);
  stopLiveAgentHost(cmcHome);
  await startGateway();
  const cliTurn2 = await consoleApi('/api/workflow-studio/workflows/chat', {
    workflowId: wfCli.id,
    requestId: 'wf-cli-2-' + randomUUID().slice(0, 8),
    text: 'CLI第二轮',
  });
  assert.equal(cliTurn2.status, 202, JSON.stringify(cliTurn2));
  assert.equal(cliTurn2.data.threadId, cliTurn1.data.threadId);
  await waitForSettledChat(wfCli.id, (chat) => chat.messages.some((m) => m.text.includes('CLI 续轮完成')));
  const cliLogs = readFixtureLog(fixtureLog).filter((e) => e.kind === 'cli');
  assert.equal(cliLogs.length, 2);
  assert.equal(cliLogs[0].conversationArg, null);
  assert.equal(cliLogs[1].conversationArg, cliLogs[0].sessionId, 'CLI turn 2 must pass --conversation with exact native sessionId from turn 1');

  // 3. Legacy migration test + guard against unadopted ordinary hidden thread.
  const wfLegacyRes = await consoleApi('/api/workflow-studio/workflows/new', {
    title: '旧记录迁移流',
    projectPath: projectDir,
    coordinatorModel: acpModel,
    executorModel: acpModel,
  });
  const wfLegacy = wfLegacyRes.data;
  const legacyThreadId = 'antigravity-legacy-coord-' + randomUUID().slice(0, 6);
  const legacyNativeId = 'acp-legacy-native-77';
  const studioDb = new DatabaseSync(path.join(localConsoleDir, 'workflow-studio', 'workflow-studio.sqlite'));
  studioDb.prepare('UPDATE workflows SET coordinator_thread_id=? WHERE id=?').run(legacyThreadId, wfLegacy.id);
  studioDb.close();
  // Seed legacy thread in shared Gateway/AgentHost StateStore WITHOUT workflowCoordinator meta.
  const seedStore = new StateStore();
  await seedStore.load();
  await seedStore.upsertThread({id: legacyThreadId, projectPath: projectDir, title: '旧规划', status: 'idle'});
  seedStore.hideThread(legacyThreadId);
  seedStore.writeAgentMeta(legacyThreadId, {model: acpModel, transport: 'acp', session: legacyNativeId, permission: 'auto'});
  // Also seed an unrelated ordinary hidden thread with NO workflow binding anywhere.
  const ordinaryHiddenId = 'antigravity-ordinary-hidden-' + randomUUID().slice(0, 6);
  await seedStore.upsertThread({id: ordinaryHiddenId, projectPath: projectDir, title: '普通隐藏历史', status: 'idle'});
  seedStore.hideThread(ordinaryHiddenId);
  seedStore.writeAgentMeta(ordinaryHiddenId, {model: acpModel, transport: 'acp', session: 'acp-unowned', permission: 'auto'});
  seedStore.close();

  const legacyTurn2 = await consoleApi('/api/workflow-studio/workflows/chat', {
    workflowId: wfLegacy.id,
    requestId: 'wf-legacy-2-' + randomUUID().slice(0, 8),
    text: '旧记录迁移续轮',
  });
  assert.equal(legacyTurn2.status, 202, JSON.stringify(legacyTurn2));
  for (let i = 0; i < 80; i++) {
    const c = await consoleApi(`/api/workflow-studio/chat?workflowId=${encodeURIComponent(wfLegacy.id)}`);
    if (c.data.messages.some((m) => m.text.includes('ACP_LEGACY_MIGRATED_OK'))) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const legacyResumeLog = readFixtureLog(fixtureLog).find((e) => e.kind === 'acp' && e.sessionId === legacyNativeId && e.method === 'session/prompt');
  assert.ok(legacyResumeLog, 'legacy coordinator resumed with its original native sessionId');

  // Ordinary hidden thread with NO authoritative workflow binding must NOT be adopted even if workflowId is supplied.
  const spoofLegacyRes = await gwApi('/api/workflow-tasks', {
    requestId: 'spoof-ordinary-' + randomUUID().slice(0, 8),
    workflowId: wfLegacy.id,
    threadId: ordinaryHiddenId,
    projectPath: projectDir,
    text: '不能接管普通隐藏',
    model: acpModel,
    permission: 'auto',
  });
  assert.ok(spoofLegacyRes.status >= 400, 'ordinary hidden thread without authoritative binding is refused');
  const directUnboundRes = await gwApi('/api/workflow-tasks', {
    requestId: 'spoof-direct-' + randomUUID().slice(0, 8),
    workflowId: 'wf-never-existed',
    threadId: ordinaryHiddenId,
    projectPath: projectDir,
    text: '不能接管',
    model: acpModel,
    permission: 'auto',
  });
  assert.ok(directUnboundRes.status >= 400, 'unbound workflowId + hidden thread is refused');

  // 4. Two-node workflow peer small case: s1 completes -> s2 wakes hidden s1 via real peer-only MCP -> s1 continues on same native sessionId.
  const appliedRes = await consoleApi('/api/workflow-studio/workflows/apply', {
    workflowId: wfAcp.id,
    definition: {
      title: '双步 Peer 测试',
      goal: '验证真实 peer 唤醒隐藏步骤第2轮',
      steps: [
        {id: 's1', title: '步骤一', instruction: 'STEP_ONE_READY', model: acpModel},
        {id: 's2', title: '步骤二', instruction: 'STEP_TWO_SEND_PEER [PEER_SEND_NOW]', model: acpModel},
      ],
    },
  });
  assert.equal(appliedRes.status, 200);
  const startRunRes = await consoleApi('/api/workflow-studio/runs/start', {workflowId: wfAcp.id, permission: 'full'});
  assert.equal(startRunRes.status, 202);
  const runId = startRunRes.data.id;

  let runDetail;
  for (let i = 0; i < 160; i++) {
    const res = await consoleApi(`/api/workflow-studio/runs/detail?runId=${encodeURIComponent(runId)}`);
    runDetail = res.data;
    if (runDetail.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(runDetail.status, 'completed', JSON.stringify(runDetail));
  assert.ok(
    (runDetail.messages || []).some((m) => m.from === 's2' && m.to === 's1' && m.kind === 'ask' && m.text.includes('PEER_WAKEUP_BODY')),
    `run detail missing peer message: runDetail=${JSON.stringify(runDetail)}`,
  );

  assert.ok(runDetail.messages.some((m) =>
    m.from === 's1' && m.to === 's2' && m.kind === 'reply' && m.text === 'STEP_ONE_PEER_REPLIED'),
    'the hidden step must reply to the original ask before the run closes');
  const s1ThreadId = runDetail.nodes.find((n) => n.nodeId === 's1').threadId;
  const s2ThreadId = runDetail.nodes.find((n) => n.nodeId === 's2').threadId;
  assert.ok(s1ThreadId && s2ThreadId);
  const acpLogsNow = readFixtureLog(fixtureLog).filter((e) => e.kind === 'acp');
  const s1New = acpLogsNow.find((e) => e.method === 'session/new' && e.mcpServers?.[0]?.env?.some((v) => v.value === s1ThreadId));
  assert.ok(s1New, 's1 launched with peer-only MCP');
  const s1PeerPrompt = acpLogsNow.find((e) => e.method === 'session/prompt' && e.sessionId === s1New.sessionId && e.text.includes('PEER_WAKEUP_BODY'));
  assert.ok(s1PeerPrompt, 'hidden s1 second turn used the exact same native sessionId');
  assert.equal(s1PeerPrompt.mcpServers[0]?.name, 'codex-mobile-control-peer');

  // 5. Ordinary list/search APIs must hide coordinator and workflow step threads.
  const threadsRes = await gwApi('/api/threads?limit=100');
  assert.equal(threadsRes.status, 200);
  const visibleIds = new Set((threadsRes.data.threads || []).map((row) => row.id));
  for (const hiddenId of [coordThreadId, cliTurn1.data.threadId, legacyThreadId, ordinaryHiddenId, s1ThreadId, s2ThreadId]) {
    assert.equal(visibleIds.has(hiddenId), false, `ordinary /api/threads must not expose ${hiddenId}`);
  }
  const searchRes = await gwApi('/api/threads/search?q=' + encodeURIComponent('ACP_COLD_RESUMED_OK'));
  assert.equal(searchRes.status, 200);
  assert.equal((searchRes.data.matches || []).some((m) => m.threadId === coordThreadId), false, 'ordinary /api/threads/search must not expose hidden coordinator');

  // 6. Negative boundary tests against real Gateway + WS.
  // 6a. Plain /api/assistant-tasks refused on hidden coordinator and hidden step.
  assert.ok((await gwApi('/api/assistant-tasks', {requestId: 'neg-plain-coord', threadId: coordThreadId, text: 'nope', model: acpModel})).status >= 400);
  assert.ok((await gwApi('/api/assistant-tasks', {requestId: 'neg-plain-step', threadId: s1ThreadId, text: 'nope', model: acpModel})).status >= 400);

  // 6b. Forged workflowPeer/workflowCoordinator/workflowId on /api/assistant-tasks refused by .strict().
  assert.ok((await gwApi('/api/assistant-tasks', {
    requestId: 'neg-forged-1', threadId: coordThreadId, text: 'nope', model: acpModel, workflowCoordinator: {workflowId: wfAcp.id},
  })).status >= 400);
  assert.ok((await gwApi('/api/assistant-tasks', {
    requestId: 'neg-forged-2', threadId: s1ThreadId, text: 'nope', model: acpModel, workflowPeer: {runId, nodeId: 's1'},
  })).status >= 400);

  // 6c. Forged markers over WebSocket refused by managedThread / hidden filter.
  const wsReqId = 'neg-ws-' + randomUUID().slice(0, 8);
  const wsResult = await new Promise((resolve) => {
    const ws = new WebSocket(`${gwOrigin.replace('http', 'ws')}/ws`, {headers: {Authorization: `Bearer ${gwToken}`}});
    ws.on('open', () => {
      ws.send(JSON.stringify({
        type: 'turn.start',
        requestId: wsReqId,
        threadId: coordThreadId,
        projectPath: projectDir,
        text: 'ws spoof',
        model: acpModel,
        workflowCoordinator: {workflowId: wfAcp.id},
      }));
    });
    ws.on('error', (err) => { resolve({type: 'ws-error', message: err.message}); });
    ws.on('message', (buf) => {
      const ev = JSON.parse(String(buf));
      if ((ev.type === 'error' || ev.type === 'turn.started') && ev.requestId === wsReqId) {
        ws.close();
        resolve(ev);
      }
    });
    setTimeout(() => { try { ws.close(); } catch {} resolve({type: 'timeout'}); }, 5_000);
  });
  assert.equal(wsResult.type, 'error', `WS spoofed marker must be refused, got ${JSON.stringify(wsResult)}`);

  // 6d. Cross-workflowId / cross-role / wrong project / untrusted project refused.
  assert.ok((await gwApi('/api/workflow-tasks', {
    requestId: 'neg-wrong-wf-' + randomUUID().slice(0, 8),
    workflowId: wfCli.id,
    threadId: coordThreadId,
    projectPath: projectDir,
    text: 'wrong wf',
    model: acpModel,
    permission: 'auto',
  })).status >= 400);
  assert.ok((await gwApi('/api/workflow-tasks', {
    requestId: 'neg-step-as-coord-' + randomUUID().slice(0, 8),
    workflowId: wfAcp.id,
    threadId: s1ThreadId,
    projectPath: projectDir,
    text: 'step as coord',
    model: acpModel,
    permission: 'auto',
  })).status >= 400);
  assert.ok((await gwApi('/api/workflow-tasks', {
    requestId: 'neg-wrong-dir-' + randomUUID().slice(0, 8),
    workflowId: wfAcp.id,
    threadId: coordThreadId,
    projectPath: otherProjectDir,
    text: 'untrusted dir',
    model: acpModel,
    permission: 'auto',
  })).status >= 400);

  // 6e. Closed run blocks further peer send on s1/s2.
  const chDb = new DatabaseSync(path.join(cmcHome, 'cross-harness.sqlite'), {readOnly: true});
  const s1Row = chDb.prepare('SELECT id FROM tasks WHERE childId=?').get(s1ThreadId);
  chDb.close();
  assert.ok(s1Row?.id);
  const closedPeerRes = await gwApi('/api/cross-harness/peer/send', {
    childId: s2ThreadId,
    targetTaskId: s1Row.id,
    text: 'after close',
  });
  assert.ok(closedPeerRes.status >= 400);

  // 6f. Archived and deleted coordinators are refused by store.findStoredThread even with valid workflowId.
  const archiveStore = new StateStore();
  await archiveStore.load();
  const coordRecord = archiveStore.findStoredThread(coordThreadId);
  assert.ok(coordRecord);
  await archiveStore.archiveThread(coordThreadId, coordRecord);
  assert.ok((await gwApi('/api/workflow-tasks', {
    requestId: 'neg-archived-' + randomUUID().slice(0, 8),
    workflowId: wfAcp.id,
    threadId: coordThreadId,
    projectPath: projectDir,
    text: 'archived coord',
    model: acpModel,
    permission: 'auto',
  })).status >= 400);

  const cliCoordId = cliTurn1.data.threadId;
  await archiveStore.deleteThread(cliCoordId);
  archiveStore.close();
  assert.ok((await gwApi('/api/workflow-tasks', {
    requestId: 'neg-deleted-' + randomUUID().slice(0, 8),
    workflowId: wfCli.id,
    threadId: cliCoordId,
    projectPath: projectDir,
    text: 'deleted coord',
    model: cliModel,
    permission: 'auto',
  })).status >= 400);
});
