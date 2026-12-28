import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const updateScript = path.join(repoRoot, "Update-InstalledGateway.ps1");

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on("error", reject);
  });
}

async function sha256(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function gatewayIndexScript(version, mode = "ok") {
  if (mode === "crash-on-boot") {
    return [
      'import { helperValue } from "./helper.js";',
      'console.error("simulated startup crash:", helperValue);',
      "process.exit(1);",
      "",
    ].join("\n");
  }
  return [
    'import http from "node:http";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { helperValue } from "./helper.js";',
    'const home = process.env.CODEX_MOBILE_CONTROL_HOME;',
    'const cfg = JSON.parse(fs.readFileSync(path.join(home, "server.json"), "utf8"));',
    'const gateFile = path.join(home, "gate-state.json");',
    `const version = ${JSON.stringify(version)};`,
    'const server = http.createServer((req, res) => {',
    '  const url = (req.url || "/").split("?")[0];',
    '  res.setHeader("Content-Type", "application/json");',
    '  if (url === "/health") {',
    '    res.end(JSON.stringify({ ok: true, version, helperValue }));',
    '    return;',
    '  }',
    '  if (url === "/api/codex/status") {',
    '    const gate = fs.existsSync(gateFile) ? JSON.parse(fs.readFileSync(gateFile, "utf8")) : {};',
    '    res.end(JSON.stringify({ codex: { running: true, initialized: true, transport: "cli", pendingRequests: gate.pendingRequests || 0 } }));',
    '    return;',
    '  }',
    '  if (url === "/api/threads") {',
    '    const gate = fs.existsSync(gateFile) ? JSON.parse(fs.readFileSync(gateFile, "utf8")) : {};',
    '    res.end(JSON.stringify({ threads: gate.threads || [] }));',
    '    return;',
    '  }',
    '  if (url === "/api/codex/start" && req.method === "POST") {',
    '    res.end(JSON.stringify({ codex: { running: true } }));',
    '    return;',
    '  }',
    '  res.statusCode = 404;',
    '  res.end(JSON.stringify({ error: "not found" }));',
    '});',
    'server.listen(cfg.port, "127.0.0.1");',
    "",
  ].join("\n");
}

const requiredScriptFiles = [
  "public-entry.mjs",
  "public-routes.mjs",
  "public-services.mjs",
  "tunnel-relay.mjs",
  "cross-harness-panel.mjs",
  "cross-harness-panel-launcher.mjs",
  "background-service.vbs",
  "start-shared-desktop.ps1",
  "deepseek-mobile-policy.mjs",
  "opencode-mobile-policy.mjs",
  "opencode-mobile-policy-shared.mjs",
  "zcode-shared-backend.mjs",
  "zcode-shared-proxy.mjs",
  "zcode-shared-install.mjs",
  "zcode-desktop-entry.cjs",
  "cross-harness-mcp.mjs",
  "cross-harness-gateway.mjs",
  "cross-harness-peer-mcp.mjs",
  "cross-harness-panel.mjs",
  "cross-harness-panel-launcher.mjs",
  "cross-harness-panel-host.mjs",
  "dsh-bridge-client.mjs",
  "dsh-mobile-bridge.mjs",
  "claude-peer-hook.mjs",
  "claude-desktop-peer-mcp.mjs",
];

async function populateTree(baseDir, { version, helperText = "v1-helper", consoleText = "console-v1", mode = "ok", omitHelper = false }) {
  await fs.mkdir(path.join(baseDir, "dist", "services"), { recursive: true });
  await fs.mkdir(path.join(baseDir, "public"), { recursive: true });
  await fs.mkdir(path.join(baseDir, "scripts", "opencode-mobile-policy-v2"), { recursive: true });
  await fs.mkdir(path.join(baseDir, "scripts", "hermes-mobile-acp"), { recursive: true });

  await fs.writeFile(path.join(baseDir, "dist", "index.js"), gatewayIndexScript(version, mode));
  if (!omitHelper) {
    await fs.writeFile(
      path.join(baseDir, "dist", "helper.js"),
      `export const helperValue = ${JSON.stringify(helperText)};\n`,
    );
  }
  await fs.writeFile(path.join(baseDir, "dist", "protocol.js"), `export const proto = ${JSON.stringify(version)};\n`);
  await fs.writeFile(path.join(baseDir, "public", "console.html"), "<!doctype html><html></html>\n");
  await fs.writeFile(path.join(baseDir, "public", "console.js"), `window.__VER = ${JSON.stringify(consoleText)};\n`);
  await fs.writeFile(path.join(baseDir, "package.json"), JSON.stringify({ name: "fixture-gateway", type: "module", version }, null, 2));
  await fs.writeFile(path.join(baseDir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2));

  for (const name of requiredScriptFiles) {
    await fs.writeFile(path.join(baseDir, "scripts", name), `// fixture ${name} ${version}\n`);
  }
  await fs.writeFile(path.join(baseDir, "scripts", "opencode-mobile-policy-v2", "index.mjs"), "// v2\n");
  await fs.writeFile(path.join(baseDir, "scripts", "hermes-mobile-acp", "index.mjs"), "// hermes\n");
}

async function createR1Fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-r1-"));
  const installed = path.join(root, "install", "gateway");
  const source = path.join(root, "source");
  const dataDir = path.join(root, "data");
  const artifactsDir = path.join(root, "artifacts");
  const bridgeDir = path.join(root, "bridge");
  const port = await findFreePort();

  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });
  await fs.mkdir(bridgeDir, { recursive: true });

  await populateTree(installed, { version: "0.6.100", helperText: "v100", consoleText: "console-100" });
  await populateTree(source, { version: "0.6.200", helperText: "v200", consoleText: "console-200" });

  // Copy real verifier/check probes into source/scripts so staging and health probes run real code.
  await fs.copyFile(
    path.join(repoRoot, "server", "scripts", "local-gateway-check.mjs"),
    path.join(source, "scripts", "local-gateway-check.mjs"),
  );
  await fs.copyFile(
    path.join(repoRoot, "server", "scripts", "verify-module-closure.mjs"),
    path.join(source, "scripts", "verify-module-closure.mjs"),
  );

  await fs.writeFile(
    path.join(dataDir, "server.json"),
    JSON.stringify({ host: "127.0.0.1", port, token: "fixture-r1-token-0123456789abcdef", projectRoots: [], https: { enabled: false } }, null, 2),
  );
  await fs.writeFile(path.join(dataDir, "credentials.json"), JSON.stringify({ secret: "preserved-credential" }));
  await fs.writeFile(path.join(dataDir, "session-history.jsonl"), '{"id":"s1","title":"preserved"}\n');

  // Start the initial installed v0.6.100 gateway.
  const startGateway = () =>
    spawn(process.execPath, [path.join(installed, "dist", "index.js")], {
      cwd: installed,
      env: { ...process.env, CODEX_MOBILE_CONTROL_HOME: dataDir },
      stdio: "ignore",
      detached: false,
    });

  let gwProc = startGateway();
  const waitHealthy = async (expectedVersion) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          const data = await res.json();
          if (!expectedVersion || data.version === expectedVersion) return data;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`gateway port ${port} did not become healthy with ${expectedVersion}`);
  };

  await waitHealthy("0.6.100");

  // Also spawn an unrelated simulated external agent child process (AGY/ZCode/Codex worker) to confirm R1 leaves it alive.
  const workerProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });

  function buildPsArgs(extraArgs = [], logPath, { includeDesktopBridge = false, lockRetryCount = 3, lockRetryDelayMs = 80 } = {}) {
    return [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      updateScript,
      "-SkipBuild",
      ...(includeDesktopBridge ? [] : ["-SkipDesktopBridge"]),
      "-InstalledDirectory",
      installed,
      "-DataDirectory",
      dataDir,
      "-SourceDirectory",
      source,
      "-ArtifactsDirectory",
      artifactsDir,
      "-DesktopBridgeDirectory",
      bridgeDir,
      "-LogPath",
      logPath,
      "-LockRetryCount",
      String(lockRetryCount),
      "-LockRetryDelayMs",
      String(lockRetryDelayMs),
      "-HealthTimeoutMs",
      "5000",
      ...extraArgs,
    ];
  }

  async function spawnUpdate(extraArgs = [], logName = "update.json", opts = {}) {
    const logPath = path.join(artifactsDir, logName);
    const psOutPath = path.join(artifactsDir, `${logName}.stdout.txt`);
    const psErrPath = path.join(artifactsDir, `${logName}.stderr.txt`);
    const args = buildPsArgs(extraArgs, logPath, opts);
    const [outFh, errFh] = await Promise.all([fs.open(psOutPath, "w"), fs.open(psErrPath, "w")]);
    const child = spawn("powershell.exe", args, {
      cwd: repoRoot,
      stdio: ["ignore", outFh.fd, errFh.fd],
    });
    const finished = new Promise((resolve) => {
      child.on("exit", async (exitCode) => {
        await Promise.all([outFh.close().catch(() => {}), errFh.close().catch(() => {})]);
        const [stdout, stderr] = await Promise.all([
          fs.readFile(psOutPath, "utf8").catch(() => ""),
          fs.readFile(psErrPath, "utf8").catch(() => ""),
        ]);
        let log = null;
        try {
          log = JSON.parse(await fs.readFile(logPath, "utf8"));
        } catch {
          // ignore
        }
        resolve({ code: exitCode ?? 1, stdout, stderr, logPath, log });
      });
    });
    return { child, logPath, finished };
  }

  async function runUpdate(extraArgs = [], logName = "update.json", opts = {}) {
    const { finished } = await spawnUpdate(extraArgs, logName, opts);
    return await finished;
  }

  async function killPortOwners() {
    for (const p of [gwProc, workerProc]) {
      try {
        p.kill();
      } catch {
        // ignore
      }
    }
    // Also clean up any restarted gateway child still listening on our ephemeral port.
    await new Promise((resolve) => {
      const ps = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: "ignore" },
      );
      ps.on("close", resolve);
    });
  }

  return {
    root,
    installed,
    source,
    dataDir,
    artifactsDir,
    bridgeDir,
    port,
    workerProc,
    waitHealthy,
    runUpdate,
    spawnUpdate,
    async cleanup() {
      await killPortOwners();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function holdExclusiveLock(filePath) {
  const escaped = filePath.replaceAll("'", "''");
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `$fs=[IO.File]::Open('${escaped}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::ReadWrite); Write-Output 'LOCKED'; [Console]::In.ReadLine(); $fs.Dispose()`,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const ready = new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      if (buf.includes("LOCKED")) resolve();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!buf.includes("LOCKED")) reject(new Error(`lock helper exited early: ${code}`));
    });
  });
  return {
    ready,
    async release() {
      try {
        child.stdin.write("\n");
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        child.once("close", resolve);
        setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
      });
    },
  };
}

test("R1 rejects update when staged module closure has a missing module and leaves old gateway intact", async () => {
  const fixture = await createR1Fixture();
  try {
    const originalIndexHash = await sha256(path.join(fixture.installed, "dist", "index.js"));
    await fs.rm(path.join(fixture.source, "dist", "helper.js"));

    const result = await fixture.runUpdate([], "missing-module.json");
    assert.notEqual(result.code, 0);
    assert.equal(result.log?.status, "aborted-before-cutover");
    assert.equal(await sha256(path.join(fixture.installed, "dist", "index.js")), originalIndexHash);
    const health = await fixture.waitHealthy("0.6.100");
    assert.equal(health.ok, true);
  } finally {
    await fixture.cleanup();
  }
});

test("R1 rejects update when active non-hosted requests or tasks exist", async () => {
  const fixture = await createR1Fixture();
  try {
    await fs.writeFile(
      path.join(fixture.dataDir, "gate-state.json"),
      JSON.stringify({ pendingRequests: 2, threads: [{ id: "claude-1", title: "active", status: "running" }] }),
    );
    const result = await fixture.runUpdate([], "active-task.json");
    assert.notEqual(result.code, 0);
    assert.equal(result.log?.status, "aborted-before-cutover");
    const health = await fixture.waitHealthy("0.6.100");
    assert.equal(health.ok, true);
  } finally {
    await fixture.cleanup();
  }
});

test("R1 rolls back previously cutover files and restores healthy old gateway when mid-cutover hits locked file", async () => {
  const fixture = await createR1Fixture();
  const lockTarget = path.join(fixture.installed, "public", "console.js");
  const lock = holdExclusiveLock(lockTarget);
  try {
    await lock.ready;
    const oldDistHash = await sha256(path.join(fixture.installed, "dist", "helper.js"));
    const oldConsoleHash = await sha256(lockTarget);

    // dist\helper.js is cut over first, then public\console.js fails after retries -> full rollback of dist & reboot v0.6.100.
    const result = await fixture.runUpdate([], "mid-cutover-lock.json");
    assert.notEqual(result.code, 0);
    assert.equal(result.log?.status, "rolled-back");
    assert.equal(await sha256(path.join(fixture.installed, "dist", "helper.js")), oldDistHash);
    assert.equal(await sha256(lockTarget), oldConsoleHash);
    const health = await fixture.waitHealthy("0.6.100");
    assert.equal(health.ok, true);
    assert.equal(health.helperValue, "v100");
  } finally {
    await lock.release();
    await fixture.cleanup();
  }
});

test("R1 rolls back targeted module update when second module is locked", async () => {
  const fixture = await createR1Fixture();
  const lockTarget = path.join(fixture.installed, "dist", "protocol.js");
  const lock = holdExclusiveLock(lockTarget);
  try {
    await lock.ready;
    const oldConsoleHash = await sha256(path.join(fixture.installed, "public", "console.js"));
    const result = await fixture.runUpdate(["-Modules", "console,protocol"], "modules-lock.json");
    assert.notEqual(result.code, 0);
    assert.equal(result.log?.status, "rolled-back");
    assert.equal(await sha256(path.join(fixture.installed, "public", "console.js")), oldConsoleHash);
    const health = await fixture.waitHealthy("0.6.100");
    assert.equal(health.ok, true);
  } finally {
    await lock.release();
    await fixture.cleanup();
  }
});

test("R1 rolls back to healthy previous version when new entrypoint crashes on boot", async () => {
  const fixture = await createR1Fixture();
  try {
    const oldIndexHash = await sha256(path.join(fixture.installed, "dist", "index.js"));
    await fs.writeFile(
      path.join(fixture.source, "dist", "index.js"),
      gatewayIndexScript("0.6.200", "crash-on-boot"),
    );
    const result = await fixture.runUpdate([], "boot-crash.json");
    assert.notEqual(result.code, 0);
    assert.equal(result.log?.status, "rolled-back");
    assert.equal(await sha256(path.join(fixture.installed, "dist", "index.js")), oldIndexHash);
    const health = await fixture.waitHealthy("0.6.100");
    assert.equal(health.ok, true);
  } finally {
    await fixture.cleanup();
  }
});

test("R1 succeeds on clean full update, preserves user credentials/sessions and leaves unrelated execution workers alive", async () => {
  const fixture = await createR1Fixture();
  try {
    const result = await fixture.runUpdate(["-KeepRollbackSnapshot"], "clean-success.json");
    assert.equal(result.code, 0, `stderr=${result.stderr} stdout=${result.stdout}`);
    assert.equal(result.log?.status, "succeeded");
    assert(result.log?.stagingDirectory);

    const health = await fixture.waitHealthy("0.6.200");
    assert.equal(health.ok, true);
    assert.equal(health.helperValue, "v200");

    // Verify credentials and session files untouched and unrelated external execution process still alive.
    const creds = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "credentials.json"), "utf8"));
    assert.equal(creds.secret, "preserved-credential");
    const sess = await fs.readFile(path.join(fixture.dataDir, "session-history.jsonl"), "utf8");
    assert.match(sess, /"id":"s1"/);
    assert.equal(fixture.workerProc.exitCode, null);

    // Also verify targeted -Modules update path succeeds cleanly on top of v0.6.200.
    await fs.writeFile(path.join(fixture.source, "public", "console.js"), 'window.__VER = "console-201";\n');
    const modResult = await fixture.runUpdate(["-Modules", "console"], "module-success.json");
    assert.equal(modResult.code, 0, `stderr=${modResult.stderr}`);
    assert.equal(modResult.log?.status, "succeeded");
    assert.match(await fs.readFile(path.join(fixture.installed, "public", "console.js"), "utf8"), /console-201/);
  } finally {
    await fixture.cleanup();
  }
});

test("R1 full update with DesktopBridge verifies bridge update & rollback restores previous bridge", async () => {
  const fixture = await createR1Fixture();
  try {
    // Seed ws package marker required by Install-DesktopBridge.ps1 and an old Desktop Bridge snapshot.
    await fs.mkdir(path.join(fixture.installed, "node_modules", "ws"), { recursive: true });
    await fs.writeFile(path.join(fixture.installed, "node_modules", "ws", "package.json"), JSON.stringify({ name: "ws", version: "8.0.0" }));
    await fs.writeFile(path.join(fixture.bridgeDir, "config.json"), JSON.stringify({ oldBridge: true }));
    await fs.writeFile(path.join(fixture.bridgeDir, "desktop-bridge.mjs"), "// old bridge v100\n");
    const oldBridgeCfgHash = await sha256(path.join(fixture.bridgeDir, "config.json"));
    const oldBridgeScriptHash = await sha256(path.join(fixture.bridgeDir, "desktop-bridge.mjs"));

    // 1) Crash-on-boot after DesktopBridge installs -> both gateway AND desktop-bridge restore cleanly.
    const savedIndex = await fs.readFile(path.join(fixture.source, "dist", "index.js"), "utf8");
    await fs.writeFile(path.join(fixture.source, "dist", "index.js"), gatewayIndexScript("0.6.200", "crash-on-boot"));
    const failRes = await fixture.runUpdate([], "bridge-fail-rollback.json", { includeDesktopBridge: true });
    assert.notEqual(failRes.code, 0);
    assert.equal(failRes.log?.status, "rolled-back");
    assert(failRes.log?.steps.some((s) => s.step === "desktop-bridge" && s.state === "done"));
    assert.equal(await sha256(path.join(fixture.bridgeDir, "config.json")), oldBridgeCfgHash);
    assert.equal(await sha256(path.join(fixture.bridgeDir, "desktop-bridge.mjs")), oldBridgeScriptHash);
    const oldHealth = await fixture.waitHealthy("0.6.100");
    assert.equal(oldHealth.ok, true);

    // 2) Healthy full upgrade including real Install-DesktopBridge.ps1 builds bridge shim & updates config cleanly.
    await fs.writeFile(path.join(fixture.source, "dist", "index.js"), savedIndex);
    const okRes = await fixture.runUpdate(["-KeepRollbackSnapshot"], "bridge-full-success.json", { includeDesktopBridge: true });
    assert.equal(okRes.code, 0, `stderr=${okRes.stderr} stdout=${okRes.stdout}`);
    assert.equal(okRes.log?.status, "succeeded");
    assert(okRes.log?.steps.some((s) => s.step === "desktop-bridge" && s.state === "done"));
    const newHealth = await fixture.waitHealthy("0.6.200");
    assert.equal(newHealth.ok, true);
    const nextCfg = JSON.parse(await fs.readFile(path.join(fixture.bridgeDir, "config.json"), "utf8"));
    assert.equal(nextCfg.gatewayRoot, fixture.installed);
    const creds = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "credentials.json"), "utf8"));
    assert.equal(creds.secret, "preserved-credential");
    assert.equal(fixture.workerProc.exitCode, null);
  } finally {
    await fixture.cleanup();
  }
});

test("R1 recovers cleanly via -RecoverFrom when upgrade process is killed mid-cutover", async () => {
  const fixture = await createR1Fixture();
  const lockTarget = path.join(fixture.installed, "package.json");
  const lock = holdExclusiveLock(lockTarget);
  try {
    await lock.ready;
    const oldIndexHash = await sha256(path.join(fixture.installed, "dist", "index.js"));
    const oldConsoleHash = await sha256(path.join(fixture.installed, "public", "console.js"));
    const oldBridgeDir = path.join(fixture.bridgeDir, "desktop-bridge.mjs");
    await fs.writeFile(oldBridgeDir, "// old bridge before crash\n");
    const oldBridgeHash = await sha256(oldBridgeDir);

    // Prepare ws marker so full manifest covers gateway + bridgeDir.
    await fs.mkdir(path.join(fixture.installed, "node_modules", "ws"), { recursive: true });
    await fs.writeFile(path.join(fixture.installed, "node_modules", "ws", "package.json"), JSON.stringify({ name: "ws", version: "8.0.0" }));

    const proc = await fixture.spawnUpdate([], "cutover-killed.json", {
      includeDesktopBridge: true,
      lockRetryCount: 40,
      lockRetryDelayMs: 150,
    });

    // Wait until cutover has started AND partially overwritten dist/index.js while stalled on locked package.json.
    const deadline = Date.now() + 15000;
    let interruptedLog = null;
    while (Date.now() < deadline) {
      try {
        const log = JSON.parse(await fs.readFile(proc.logPath, "utf8"));
        const inCutover = log.steps?.some((s) => s.step === "cutover" && s.state === "started") &&
          !log.steps?.some((s) => s.step === "cutover" && s.state === "done");
        const indexOverwritten = (await sha256(path.join(fixture.installed, "dist", "index.js"))) !== oldIndexHash;
        if (inCutover && indexOverwritten) {
          interruptedLog = log;
          break;
        }
      } catch {
        // log not written yet
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(interruptedLog, "expected upgrade process to enter mid-cutover stall on locked package.json");

    // Forcefully kill the upgrade process mid-cutover!
    proc.child.kill("SIGKILL");
    const killedOutcome = await proc.finished;
    await lock.release();

    // Confirm partially applied corrupted state before recovery.
    assert.notEqual(killedOutcome.code, 0);
    assert.notEqual(await sha256(path.join(fixture.installed, "dist", "index.js")), oldIndexHash);
    assert.equal(interruptedLog.status, "cutting-over");
    assert(interruptedLog.rollbackManifest, "manifest.json path must be persisted before cutover");

    // Invoke recovery entrypoint using the interrupted transaction log.
    const recoverRes = await fixture.runUpdate(["-RecoverFrom", proc.logPath], "cutover-recover.json", {
      includeDesktopBridge: false,
    });
    assert.equal(recoverRes.code, 0, `stderr=${recoverRes.stderr} stdout=${recoverRes.stdout}`);
    assert.equal(recoverRes.log?.status, "recovered");

    // Verify all files + DesktopBridge match pre-upgrade hashes, old v0.6.100 healthy, data & worker intact.
    assert.equal(await sha256(path.join(fixture.installed, "dist", "index.js")), oldIndexHash);
    assert.equal(await sha256(path.join(fixture.installed, "public", "console.js")), oldConsoleHash);
    assert.equal(await sha256(oldBridgeDir), oldBridgeHash);
    const restoredHealth = await fixture.waitHealthy("0.6.100");
    assert.equal(restoredHealth.ok, true);
    assert.equal(restoredHealth.helperValue, "v100");
    const creds = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "credentials.json"), "utf8"));
    assert.equal(creds.secret, "preserved-credential");
    assert.equal(fixture.workerProc.exitCode, null);
  } finally {
    await lock.release();
    await fixture.cleanup();
  }
});
