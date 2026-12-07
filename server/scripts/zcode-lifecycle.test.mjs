import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { attachSharedZcodeSocket, ZcodeWorkspaceBridge } from "./zcode-shared-backend.mjs";
import { installSharedZcode } from "./zcode-shared-install.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

function createFakeSocket() {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.bufferedAmount = 0;
  socket.rows = [];
  socket.send = (raw) => socket.rows.push(JSON.parse(raw));
  socket.close = () => {
    if (socket.readyState === 3) return;
    socket.readyState = 3;
    socket.emit("close");
  };
  return socket;
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

async function createControllableNativeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-z2-native-"));
  const stateFile = path.join(root, "native-state.json");
  await fs.writeFile(
    stateFile,
    JSON.stringify({
      projection: { status: "idle", backgroundJobs: [] },
      failBootstrap: false,
      delayBootstrapMs: 0,
    }),
  );

  const scriptPath = path.join(root, "fake-native-app-server.mjs");
  await fs.writeFile(
    scriptPath,
    [
      'import fs from "node:fs";',
      'import { createInterface } from "node:readline";',
      `const statePath = ${JSON.stringify(stateFile)};`,
      'const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));',
      'process.stdout.write(JSON.stringify({ method: "startup/storageState", params: { databaseId: "session", phase: "ready" } }) + "\\n");',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  const st = readState();',
      '  const reply = () => {',
      '    if (msg.method === "provider/updateAccountConfig" && st.failBootstrap) {',
      '      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "simulated bootstrap failure" } }) + "\\n");',
      '      return;',
      '    }',
      '    if (msg.method === "session/read") {',
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: { projection: st.projection } }) + "\\n");',
      '      return;',
      '    }',
      '    if (msg.method === "session/send") {',
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: { accepted: true } }) + "\\n");',
      '      return;',
      '    }',
      '    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true, method: msg.method, pid: process.pid } }) + "\\n");',
      '  };',
      '  if ((st.delayBootstrapMs || 0) > 0 && msg.method === "provider/updateAccountConfig") {',
      '    setTimeout(reply, st.delayBootstrapMs);',
      '  } else {',
      '    reply();',
      '  }',
      '});',
      'rl.on("close", () => process.exit(0));',
    ].join("\n"),
  );

  const spawnedPids = [];
  const runtimes = new Map();
  const ctx = {
    WebSocket: { OPEN: 1 },
    config: {
      command: process.execPath,
      args: [scriptPath],
      env: {},
      legacySessions: [],
    },
  };

  function openClient(role, cwd = root) {
    const sock = createFakeSocket();
    attachSharedZcodeSocket(ctx, runtimes, sock);
    sock.emit("message", JSON.stringify({ type: "attach", role, cwd }));
    return sock;
  }

  async function setState(patch) {
    const prev = JSON.parse(await fs.readFile(stateFile, "utf8"));
    await fs.writeFile(stateFile, JSON.stringify({ ...prev, ...patch }));
  }

  return {
    root,
    scriptPath,
    runtimes,
    ctx,
    spawnedPids,
    openClient,
    setState,
    async cleanup() {
      for (const runtime of runtimes.values()) {
        runtime.dispose(true);
      }
      await new Promise((r) => setTimeout(r, 30));
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test("Z2 readonly queries do not start child process and desktop receives storage ready signal", async () => {
  const fixture = await createControllableNativeFixture();
  try {
    // Wait for status and readonly RPC only via gateway without waking? Gateway RPC does wake if sent,
    // while status query never spawns runtimes, and deferred/readonly probes on an active bridge do not extend idleMs.
    const statusSock = createFakeSocket();
    attachSharedZcodeSocket(fixture.ctx, fixture.runtimes, statusSock);
    statusSock.emit("message", JSON.stringify({ type: "status" }));
    assert.equal(statusSock.rows[0].runtimes.length, 0);
    assert.equal(fixture.runtimes.size, 0);

    // Desktop attaches -> wakes real native child & delivers startup/storageState=ready.
    const desktop = fixture.openClient("desktop");
    const deadline = Date.now() + 4000;
    while (
      !desktop.rows.some(
        (r) => r.method === "startup/storageState" && r.params?.phase === "ready",
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const readyFrame = desktop.rows.find(
      (r) => r.method === "startup/storageState" && r.params?.phase === "ready",
    );
    assert(readyFrame, "desktop must receive startup/storageState=ready");

    const runtime = [...fixture.runtimes.values()][0];
    const realPid = runtime.child?.pid;
    assert(realPid && isPidAlive(realPid), "real native child process should be running");

    // Readonly queries must NOT bump lastUsedAt or populate runtime.watched.
    const beforeLastUsed = runtime.lastUsedAt;
    await new Promise((r) => setTimeout(r, 20));
    const gw = fixture.openClient("gateway");
    gw.emit("message", JSON.stringify({ id: 10, method: "session/list", params: {} }));
    gw.emit(
      "message",
      JSON.stringify({
        id: 11,
        method: "session/create",
        params: { sessionId: "cat-1", persistence: "deferred" },
      }),
    );
    gw.emit("message", JSON.stringify({ id: 12, method: "session/read", params: { sessionId: "cat-1" } }));
    const rpcDeadline = Date.now() + 3000;
    while (gw.rows.filter((r) => r.id >= 10).length < 3 && Date.now() < rpcDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(gw.rows.filter((r) => r.id >= 10).length, 3);
    assert.equal(runtime.lastUsedAt, beforeLastUsed, "readonly & deferred queries must not extend idle deadline");
    assert.equal(runtime.watched.has("cat-1"), false, "readonly queries must not add session to watched");

    gw.close();
    desktop.close();
    await runtime.reclaim();
    assert.equal(await waitForPidExit(realPid), true, "child process must exit cleanly after reclaim");
    assert.equal(fixture.runtimes.size, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("Z2 disconnecting last observer during wake cleans up runtime and exits real child with zero leaks", async () => {
  const fixture = await createControllableNativeFixture();
  try {
    // 1. Disconnect immediately before wake microtask spawns child -> runtime removed, 0 child spawned.
    const d1 = fixture.openClient("desktop");
    assert.equal(fixture.runtimes.size, 1);
    d1.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fixture.runtimes.size, 0, "runtime must be removed when observer closes during initial wake");

    // 2. Seed bootstrap, make bootstrap slow, disconnect while wake is in-flight -> spawns then immediately reclaims.
    const d2 = fixture.openClient("desktop");
    const runtime = [...fixture.runtimes.values()][0];
    while (!runtime.child) await new Promise((r) => setTimeout(r, 20));
    const firstPid = runtime.child.pid;
    d2.emit("message", JSON.stringify({ id: 1, method: "provider/updateAccountConfig", params: { rev: 1 } }));
    while (!d2.rows.some((r) => r.id === 1)) await new Promise((r) => setTimeout(r, 20));
    runtime.releaseChild();
    await waitForPidExit(firstPid);

    await fixture.setState({ delayBootstrapMs: 120 });
    d2.emit("message", JSON.stringify({ id: 2, method: "plugins/list", params: {} }));
    while (!runtime.child) await new Promise((r) => setTimeout(r, 15));
    const wakingPid = runtime.child.pid;
    assert(isPidAlive(wakingPid));
    d2.close();

    assert.equal(await waitForPidExit(wakingPid, 4000), true, "in-flight wake child must exit when last observer disconnects");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fixture.runtimes.size, 0, "runtimes map must be empty after in-flight disconnect reclaim");
  } finally {
    await fixture.cleanup();
  }
});

test("Z2 wake failure fails queued RPCs, disposes runtime, and removes runtimes map entry", async () => {
  const fixture = await createControllableNativeFixture();
  try {
    const d1 = fixture.openClient("desktop");
    const runtime = [...fixture.runtimes.values()][0];
    while (!runtime.child) await new Promise((r) => setTimeout(r, 20));
    const pid1 = runtime.child.pid;
    d1.emit("message", JSON.stringify({ id: 1, method: "provider/updateAccountConfig", params: { rev: 1 } }));
    while (!d1.rows.some((r) => r.id === 1)) await new Promise((r) => setTimeout(r, 20));
    runtime.releaseChild();
    await waitForPidExit(pid1);

    await fixture.setState({ failBootstrap: true });
    d1.emit("message", JSON.stringify({ id: 2, method: "plugins/list", params: {} }));
    const deadline = Date.now() + 4000;
    while (!d1.rows.some((r) => r.id === 2) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const errReply = d1.rows.find((r) => r.id === 2);
    assert(errReply?.error, "queued RPC should receive bootstrap failure error");
    assert.equal(runtime.closed, true);
    assert.equal(fixture.runtimes.size, 0, "failed wake must clean up runtime entry");
    if (runtime.child?.pid) {
      assert.equal(await waitForPidExit(runtime.child.pid), true, "child spawned during failed wake must exit");
    }
  } finally {
    await fixture.cleanup();
  }
});

test("Z2 gateway idle-observer lease allows reclamation when idle, blocks when busy, and rebuilds on cold wake", async () => {
  const fixture = await createControllableNativeFixture();
  try {
    const gw = fixture.openClient("gateway");
    gw.emit("message", JSON.stringify({ id: 1, method: "provider/updateAccountConfig", params: { rev: "acc-1" } }));
    gw.emit("message", JSON.stringify({ id: 2, method: "session/resume", params: { sessionId: "sess-1" } }));
    gw.emit("message", JSON.stringify({ id: 3, method: "session/subscribe", params: { sessionId: "sess-1" } }));
    gw.emit("message", JSON.stringify({ id: 4, method: "session/send", params: { sessionId: "sess-1", content: "hi" } }));

    const deadline = Date.now() + 4000;
    while (gw.rows.filter((r) => r.id >= 1).length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const runtime = [...fixture.runtimes.values()][0];
    const pid1 = runtime.child?.pid;
    assert(pid1 && isPidAlive(pid1));

    // Gateway finishes turn and enters idle-observer lease via bridge/lease release.
    gw.emit("message", JSON.stringify({ id: 5, method: "bridge/lease", params: { action: "release", sessionId: "sess-1" } }));
    while (!gw.rows.some((r) => r.id === 5)) await new Promise((r) => setTimeout(r, 20));

    // If native projection still reports active goal or permission, reclaim MUST preserve pid1.
    await fixture.setState({ projection: { status: "idle", pendingPermissions: [{ id: "p1" }] } });
    await runtime.reclaim();
    assert.equal(runtime.child?.pid, pid1, "pending permission must block reclaim even in idle-observer mode");

    // Once native projection turns completely idle, reclaim releases heavy native child while preserving warm gateway socket!
    await fixture.setState({ projection: { status: "idle", backgroundJobs: [] } });
    await runtime.reclaim();
    assert.equal(runtime.child, null, "idle-observer gateway lease must allow releasing heavy child");
    assert.equal(await waitForPidExit(pid1), true);
    assert.equal(gw.readyState, 1, "warm gateway observer socket remains connected");

    // Cold wake on next message spawns fresh native child and restores bootstrap config, plus new peer reconnect works.
    const gw2 = fixture.openClient("gateway");
    gw.emit("message", JSON.stringify({ id: 6, method: "session/resume", params: { sessionId: "sess-1" } }));
    gw.emit("message", JSON.stringify({ id: 7, method: "session/subscribe", params: { sessionId: "sess-1" } }));
    gw2.emit("message", JSON.stringify({ id: 8, method: "session/read", params: { sessionId: "sess-1" } }));
    const wakeDeadline = Date.now() + 4000;
    while ((!gw.rows.some((r) => r.id === 7) || !gw2.rows.some((r) => r.id === 8)) && Date.now() < wakeDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid2 = runtime.child?.pid;
    assert(pid2 && pid2 !== pid1 && isPidAlive(pid2), "cold wake must launch new native child process");
    assert.equal(gw.rows.find((r) => r.id === 7)?.result?.pid, pid2);
    assert.equal(gw2.rows.find((r) => r.id === 8)?.result?.projection?.status, "idle");

    gw.close();
    gw2.close();
    await runtime.reclaim();
    assert.equal(await waitForPidExit(pid2), true);
    assert.equal(fixture.runtimes.size, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("Z2 isolated wrapper passes --prepare-storage straight to native CLI and handles upgrade + uninstall cleanly", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-z2-wrap-"));
  const gatewayRoot = path.join(root, "gateway");
  const zcodeBin = path.join(root, "zcode-app", "resources", "cli");
  const dataDir = path.join(root, "data");
  const configPath = path.join(dataDir, "zcode-bridge", "config.json");
  const cliPath = path.join(zcodeBin, "zcode.cjs");

  try {
    await fs.mkdir(path.join(gatewayRoot, "scripts"), { recursive: true });
    await fs.mkdir(zcodeBin, { recursive: true });
    await fs.copyFile(path.join(repoRoot, "server", "package.json"), path.join(gatewayRoot, "package.json"));
    await fs.symlink(
      path.join(repoRoot, "server", "node_modules"),
      path.join(gatewayRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const s of ["zcode-shared-backend.mjs", "zcode-shared-proxy.mjs", "zcode-shared-install.mjs", "zcode-desktop-entry.cjs"]) {
      await fs.copyFile(path.join(repoRoot, "server", "scripts", s), path.join(gatewayRoot, "scripts", s));
    }

    const nativeV1 = 'console.log(JSON.stringify({ version: "v1", argv: process.argv.slice(2) }));\n';
    await fs.writeFile(cliPath, nativeV1);

    const prevCmd = process.env.ZCODE_AGENT_SERVER_COMMAND;
    const prevArgs = process.env.ZCODE_AGENT_SERVER_ARGS_JSON;
    process.env.ZCODE_AGENT_SERVER_COMMAND = "stale-override.exe";
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = '["--stale"]';
    try {
      const res = await installSharedZcode({ cli: cliPath, gatewayRoot, configPath, enabled: true });
      assert.equal(res.enabled, true);
    } finally {
      if (prevCmd === undefined) delete process.env.ZCODE_AGENT_SERVER_COMMAND;
      else process.env.ZCODE_AGENT_SERVER_COMMAND = prevCmd;
      if (prevArgs === undefined) delete process.env.ZCODE_AGENT_SERVER_ARGS_JSON;
      else process.env.ZCODE_AGENT_SERVER_ARGS_JSON = prevArgs;
    }

    const savedCfg = JSON.parse(await fs.readFile(configPath, "utf8"));
    assert.equal(savedCfg.env.ZCODE_AGENT_SERVER_COMMAND, undefined);
    assert.equal(savedCfg.env.ZCODE_AGENT_SERVER_ARGS_JSON, undefined);

    // Execute wrapped zcode.cjs with --prepare-storage -> passes verbatim to zcode.mobile-native.cjs without spawning shared backend.
    const prep = spawnSync(process.execPath, [cliPath, "--prepare-storage", "--db-dir", root], {
      env: { ...process.env, CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG: configPath },
      encoding: "utf8",
    });
    assert.equal(prep.status, 0, `stderr=${prep.stderr}`);
    const parsedPrep = JSON.parse(prep.stdout.trim());
    assert.equal(parsedPrep.version, "v1");
    assert.deepEqual(parsedPrep.argv, ["--prepare-storage", "--db-dir", root]);

    // Simulate official ZCode upgrade overwriting wrapper -> re-installing captures new native v2 cleanly.
    const nativeV2 = 'console.log(JSON.stringify({ version: "v2", argv: process.argv.slice(2) }));\n';
    await fs.writeFile(cliPath, nativeV2);
    await installSharedZcode({ cli: cliPath, gatewayRoot, configPath, enabled: true });

    const prepV2 = spawnSync(process.execPath, [cliPath, "--prepare-storage"], {
      env: { ...process.env, CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG: configPath },
      encoding: "utf8",
    });
    assert.equal(prepV2.status, 0);
    assert.equal(JSON.parse(prepV2.stdout.trim()).version, "v2");

    // Disable restores v2 natively.
    await installSharedZcode({ cli: cliPath, gatewayRoot, configPath, enabled: false });
    assert.equal(await fs.readFile(cliPath, "utf8"), nativeV2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
