import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { LocalTerminal } from "../src/services/localTerminal.ts";

// Isolated fixture: a temp project directory, a recording hub, and slot budgets
// short enough that reclaim and close paths run in seconds.
async function fixture(t, options = {}) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-terminal-lifecycle-"));
  const events = [];
  const terminal = new LocalTerminal(
    { projectRoots: [projectDir] },
    { publish: event => events.push(event) },
    { maxInteractiveSessions: 2, maxCommandSessions: 8, interactiveIdleMs: 10 * 60 * 1000, ...options },
  );
  const projectId = crypto.createHash("sha256").update(path.resolve(projectDir).toLowerCase()).digest("hex").slice(0, 16);
  const untilEvent = async (predicate, timeoutMs = 20000) => {
    for (let n = 0; n < timeoutMs; n += 50) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("expected terminal event did not arrive: " + JSON.stringify(events.slice(-4)));
  };
  t.after(() => { terminal.close(); });
  return { terminal, events, projectId, untilEvent, projectDir };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a short command completes, publishes its output and releases the slot", async t => {
  const { terminal, projectId, untilEvent } = await fixture(t);
  const started = await terminal.runCommand(projectId, "echo terminal-lifecycle-ok");
  assert.equal(terminal.counts.commands, 1);
  await untilEvent(event => event.status !== "running" && event.commandId === started.commandId);
  assert.equal(terminal.counts.commands, 0, "the slot must release after exit");
});

test("stopping a long command reclaims the child process and the slot", async t => {
  const { terminal, projectId, projectDir, untilEvent } = await fixture(t);
  // The command spawns a marked grandchild and records its pid, so the stop can
  // prove the whole process tree was reclaimed, not just the direct shell.
  const pidFile = path.join(projectDir, "tree-pid.txt");
  process.env.CMC_TREE_PID_FILE = pidFile;
  const started = await terminal.runCommand(projectId, "node -e \"const {spawn}=require('child_process');const fs=require('fs');const c=spawn('ping',['-n','60','127.0.0.1'],{stdio:'ignore'});fs.writeFileSync(process.env.CMC_TREE_PID_FILE,String(c.pid));setInterval(()=>{},1000);\"");
  let grandchildPid = 0;
  for (let n = 0; n < 100 && !grandchildPid; n++) {
    grandchildPid = Number(await fs.readFile(pidFile, "utf8").catch(() => 0));
    if (!grandchildPid) await sleep(50);
  }
  assert.ok(grandchildPid > 0, "the fixture grandchild recorded its pid");
  const stop = terminal.stopCommand(started.commandId);
  assert.equal(stop.ok, true);
  // The exit receipt goes to stdout; the stderr stop-request notice also says stopped.
  await untilEvent(event => event.stream === "stdout" && event.status === "stopped" && event.commandId === started.commandId);
  assert.equal(terminal.counts.commands, 0, "the slot must release after a stop");
  let dead = false;
  for (let n = 0; n < 100 && !dead; n++) {
    try { process.kill(grandchildPid, 0); await sleep(50); } catch { dead = true; }
  }
  assert.ok(dead, `the grandchild process ${grandchildPid} must not survive the stop (tree kill)`);
});

test("a repeated stop of the same command returns the same receipt without duplicating notices", async t => {
  const { terminal, projectId, events, untilEvent } = await fixture(t);
  const started = await terminal.runCommand(projectId, "ping -n 60 127.0.0.1");
  const first = terminal.stopCommand(started.commandId);
  const second = terminal.stopCommand(started.commandId);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(events.filter(event => event.text?.includes("已请求停止命令")).length, 1, "the stop notice publishes once");
  await untilEvent(event => event.status === "stopped" && event.commandId === started.commandId);
});

test("stopping an unknown command answers with a receipt instead of an error", t => {
  return fixture(t).then(({ terminal }) => {
    const stop = terminal.stopCommand("no-such-command");
    assert.equal(stop.ok, true);
  });
});

test("interactive sessions cap at two slots and reject the third with a definite error", async t => {
  const { terminal, projectId } = await fixture(t);
  const first = await terminal.startInteractiveSession(projectId);
  const second = await terminal.startInteractiveSession(projectId);
  assert.equal(terminal.counts.interactive, 2);
  await assert.rejects(() => terminal.startInteractiveSession(projectId), /交互式终端会话已达上限/);
  terminal.stopInteractiveSession(first.sessionId);
  for (let n = 0; n < 100 && terminal.counts.interactive !== 1; n++) await sleep(50);
  const third = await terminal.startInteractiveSession(projectId);
  assert.equal(terminal.counts.interactive, 2);
  terminal.stopInteractiveSession(second.sessionId);
  terminal.stopInteractiveSession(third.sessionId);
  for (let n = 0; n < 100 && terminal.counts.interactive !== 0; n++) await sleep(50);
  assert.equal(terminal.counts.interactive, 0, "stopped slots release");
});

test("stopping an interactive session twice is idempotent and cancels in-flight delayed input", async t => {
  const { terminal, projectId } = await fixture(t);
  const session = await terminal.startInteractiveSession(projectId);
  // Ctrl+C with appendNewline=false schedules a 250 ms delayed write.
  terminal.writeInteractiveSession(session.sessionId, "\u0003", false);
  const first = terminal.stopInteractiveSession(session.sessionId);
  const second = terminal.stopInteractiveSession(session.sessionId);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  for (let n = 0; n < 100 && terminal.counts.interactive !== 0; n++) await sleep(50);
  assert.equal(terminal.counts.interactive, 0, "the slot releases even with a pending delayed write");
  const stop = terminal.stopInteractiveSession(session.sessionId);
  assert.equal(stop.ok, true, "a stop after the session ended stays a receipt");
});

test("an idle interactive session is reclaimed and its slot freed", async t => {
  const { terminal, projectId, events } = await fixture(t, { interactiveIdleMs: 400 });
  const session = await terminal.startInteractiveSession(projectId);
  assert.equal(terminal.counts.interactive, 1);
  for (let n = 0; n < 100 && terminal.counts.interactive !== 0; n++) await sleep(50);
  assert.equal(terminal.counts.interactive, 0, "idle reclaim frees the slot");
  const reclaimed = events.find(event => event.text?.includes("空闲") && event.status === "stopped");
  assert.ok(reclaimed, "the reclaim publishes a stopped receipt: " + JSON.stringify(events.slice(-2)));
});

test("close() tears everything down, is idempotent and rejects later starts", async t => {
  const { terminal, projectId, events } = await fixture(t);
  const started = await terminal.runCommand(projectId, "ping -n 60 127.0.0.1");
  const session = await terminal.startInteractiveSession(projectId);
  terminal.close();
  await sleep(400);
  assert.equal(terminal.counts.commands, 0, "commands release on close");
  assert.equal(terminal.counts.interactive, 0, "interactive sessions release on close");
  terminal.close();
  await assert.rejects(() => terminal.runCommand(projectId, "echo after-close"), /网关正在关闭/);
  await assert.rejects(() => terminal.startInteractiveSession(projectId), /网关正在关闭/);
  const closedNotice = events.filter(event => event.text?.includes("网关关闭"));
  assert.ok(closedNotice.length >= 2, "both the command and the session get a closed receipt");
  assert.ok(started.commandId && session.sessionId);
});
