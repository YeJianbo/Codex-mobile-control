// Focused replay for the smoke-test segment that times out at
// scripts/smoke-test.mjs:581 — "desktop crash history reconciles, survives
// gateway restart and can continue". Prints the raw stop receipt (or error)
// plus the follow-up send result, so the protocol expectation can be compared
// against product behavior. Uses an isolated home and a loopback port only.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const root = path.resolve(import.meta.dirname, "..");
const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-stale-replay-"));
const serverConfigPath = path.join(appHome, "server.json");
const smokePort = await new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
await fs.writeFile(serverConfigPath, `${JSON.stringify({ host: "127.0.0.1", port: smokePort, token: "replay-admin-token", projectRoots: [], https: { enabled: false } }, null, 2)}\n`, "utf8");

const tsxBin = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const staleDesktopId = "66666666-6666-6666-6666-666666666666";
const desktopStopDirectory = path.join(appHome, "codex", "sessions");
await fs.mkdir(desktopStopDirectory, { recursive: true });
await fs.writeFile(path.join(desktopStopDirectory, `rollout-${staleDesktopId}.jsonl`), [
  { type: "session_meta", payload: { id: staleDesktopId, cwd: appHome } },
  { type: "event_msg", payload: { type: "task_started", turn_id: "before-crash" } },
  { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "preserved before desktop crash" }] } },
].map(row => JSON.stringify({ ...row, timestamp: "2026-10-02T05:00:00Z" })).join("\n") + "\n");

// Mock codex app-server: same contract the smoke test relies on. thread/read
// reports notLoaded for the stale thread, thread/turns/list is unsupported.
const mockDir = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-stale-mock-"));
const mockScriptPath = path.join(mockDir, "codex-mock.mjs");
await fs.writeFile(mockScriptPath, String.raw`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let nextThread = 1;
const threadPrefix = "replay-thread-" + Date.now().toString(36) + "-";
const respond=(id,result)=>process.stdout.write(JSON.stringify({id,result})+"\n");
const notify=(method,params)=>process.stdout.write(JSON.stringify({method,params})+"\n");
const mockTurn=status=>({id:"turn-"+Math.random().toString(36).slice(2,8),status});
const mockThread=(id,cwd)=>({id,cwd:cwd||process.cwd(),status:mockTurn("idle"),turns:[]});
rl.on("line", line => {
  const message = JSON.parse(line);
  const params = message.params ?? {};
  if (message.method === "model/list") { respond(message.id, {data:[{model:"cmc-smoke-model",displayName:"Smoke model",supportedReasoningEfforts:[]}],nextCursor:null}); return; }
  if (message.method === "initialize") { respond(message.id, { serverInfo: { name: "mock-codex-app-server" } }); return; }
  if (message.method === "thread/start") { const thread = mockThread(threadPrefix + nextThread++, params.cwd); respond(message.id, { thread }); notify("thread/started", { thread }); return; }
  if (message.method === "thread/resume") { const thread = mockThread(params.threadId, params.cwd); respond(message.id, { thread }); notify("thread/started", { thread }); return; }
  if (message.method === "thread/read") { respond(message.id, { thread: { id: params.threadId, status: { type: params.threadId === "55555555-5555-5555-5555-555555555555" ? "active" : "notLoaded" } } }); return; }
  if (message.method === "thread/name/set") { respond(message.id, {}); return; }
  if (message.method === "turn/interrupt") { respond(message.id, { ok: true }); return; }
  if (message.method === "turn/start") {
    respond(message.id, { turn: mockTurn("inProgress") });
    notify("turn/started", { threadId: params.threadId, turn: mockTurn("inProgress") });
    notify("item/agentMessage/delta", { threadId: params.threadId, text: "mock:" + (params.text||"") });
    notify("turn/completed", { threadId: params.threadId, turn: mockTurn("completed") });
    return;
  }
  if (message.id !== undefined) process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32601, message: "unsupported " + message.method } }) + "\n");
});
`, "utf8");

let child;
let stdout = "";
let stderr = "";
function startServer() {
  stdout = "";
  stderr = "";
  child = spawn(process.execPath, [tsxBin, "src/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      CODEX_MOBILE_CONTROL_CODEX_BIN: process.execPath,
      CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX: JSON.stringify([mockScriptPath]),
      CODEX_MOBILE_CONTROL_WS_HEARTBEAT_MS: "250",
      CODEX_MOBILE_CONTROL_HOME: appHome,
      CODEX_HOME: path.join(appHome, "codex"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", c => { stdout += c.toString(); });
  child.stderr.on("data", c => { stderr += c.toString(); });
  return child;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitForHealth() {
  for (let n = 0; n < 100; n++) {
    try {
      const r = await fetch(`http://127.0.0.1:${smokePort}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(100);
  }
  throw Error("gateway did not become healthy\n" + stdout + "\n" + stderr);
}
const json = async (p, options = {}) => {
  const r = await fetch(`http://127.0.0.1:${smokePort}${p}`, options);
  return { status: r.status, body: await r.json() };
};
const admin = { Authorization: "Bearer replay-admin-token", "Content-Type": "application/json" };

startServer();
await waitForHealth();

console.log("== phase 1.5: desktop-stop thread cwd resolution (goal 400 repro) ==");
const desktopStopId2 = "55555555-5555-5555-5555-555555555555";
await fs.writeFile(path.join(desktopStopDirectory, `rollout-${desktopStopId2}.jsonl`),
  JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: desktopStopId2, cwd: appHome } }) + "\n" +
  JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "desktop-stop-turn" } }) + "\n" +
  JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "desktop stop fixture" }] } }) + "\n");
await sleep(500);
const list = await json("/api/threads?limit=50", { headers: admin });
const stopThread = (list.body.threads || []).find(t => t.id === desktopStopId2);
console.log("threads list entry:", stopThread ? JSON.stringify({ id: stopThread.id, status: stopThread.status, projectPath: stopThread.projectPath }) : "MISSING");
const goalAttempt = await fetch(`http://127.0.0.1:${smokePort}/api/threads/${desktopStopId2}/goal`, {
  method: "PATCH", headers: admin, body: JSON.stringify({ status: "paused" }),
});
console.log("goal PATCH status:", goalAttempt.status, JSON.stringify(await goalAttempt.json()).slice(0, 200));

console.log("== phase 1: history reconciles the stale desktop turn ==");
let response;
const deadline = Date.now() + 10000;
do {
  response = await json(`/api/threads/${staleDesktopId}/events`, { headers: admin });
  if (response.status === "interrupted") break;
  await sleep(100);
} while (Date.now() < deadline);
console.log("history status:", response.status, "| has preserved delta:", response.body.events.some(e => e.type === "message.delta" && e.text === "preserved before desktop crash"), "| has recovery turn.completed:", response.body.events.some(e => e.type === "turn.completed" && e.status === "interrupted"));

console.log("== phase 2: gateway restart ==");
child.kill();
await new Promise(r => child.once("exit", r));
await sleep(500);
startServer();
await waitForHealth();
const restored = await json(`/api/threads/${staleDesktopId}/events`, { headers: admin });
console.log("restored status:", restored.status);

console.log("== phase 3: stop receipt on the restarted gateway (raw frames) ==");
const ws = new WebSocket(`ws://127.0.0.1:${smokePort}/ws?token=replay-admin-token`);
const frames = [];
ws.on("message", raw => {
  const parsed = JSON.parse(raw.toString());
  frames.push(parsed);
  console.log("  <-", JSON.stringify(parsed).slice(0, 220));
});
await new Promise((resolve, reject) => {
  ws.once("open", resolve);
  ws.once("error", reject);
});
await sleep(300);
frames.length = 0; // Ignore the initial snapshot burst; log only the stop exchange.
ws.send(JSON.stringify({ type: "turn.interrupt", threadId: staleDesktopId, requestId: "stale-stop" }));
console.log("  -> turn.interrupt sent");
let receipt = null;
for (let n = 0; n < 150 && !receipt; n++) {
  await sleep(100);
  receipt = frames.find(e => e.type === "turn.completed" && e.requestId === "stale-stop") || null;
}
console.log("stop receipt:", receipt ? JSON.stringify(receipt) : "NONE within 15s");
if (!receipt) {
  console.log("non-receipt frames after interrupt:", JSON.stringify(frames.filter(e => e.type !== "connected" && e.type !== "snapshot").slice(0, 8)));
  const after = await json(`/api/threads/${staleDesktopId}/events`, { headers: admin });
  console.log("post-stop history status:", after.status, "last events:", JSON.stringify(after.body.events.slice(-3)));
  const err = stderr.split("\n").filter(l => l.includes("Error") || l.includes("error")).slice(-5);
  console.log("gateway stderr tail:", err.join("\n"));
}

console.log("== phase 4: same-turn follow-up send ==");
const queueBefore = await json(`/api/threads/${staleDesktopId}/queue`, { headers: admin });
console.log("queue before send:", JSON.stringify(queueBefore.body).slice(0, 160));
ws.send(JSON.stringify({ type: "turn.start", threadId: staleDesktopId, text: "continue-recovered" }));
console.log("  -> turn.start sent");
let resumed = null;
for (let n = 0; n < 150 && !resumed; n++) {
  await sleep(100);
  resumed = frames.find(e => e.type === "message.delta" && e.text?.includes("mock:continue-recovered")) || null;
}
console.log("follow-up delta:", resumed ? JSON.stringify(resumed).slice(0, 160) : "NONE within 15s");
const afterSend = await json(`/api/threads/${staleDesktopId}/events`, { headers: admin });
console.log("history status after send:", afterSend.status, "| contains continue delta:", afterSend.body.events.some(e => e.type === "message.delta" && e.text?.includes("mock:continue-recovered")));
ws.close();
child.kill();
await sleep(300);
console.log("replay complete");
process.exit(0);
