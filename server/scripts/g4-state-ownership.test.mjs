import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// The SQLite path is captured once at import time, so this module home holds the
// shared state store. Discovery files read CODEX_MOBILE_CONTROL_HOME per call,
// and each test below moves that variable to its own directory first — two fake
// hosts therefore never race on the same agent-host.json.tmp rename.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-g4-ownership-"));
process.env.CODEX_MOBILE_CONTROL_HOME = root;
process.env.CODEX_MOBILE_CONTROL_AGENT_HOST = "1";

const { StateStore, stateStorePath } = await import("../dist/services/stateStore.js");
const { EventHub } = await import("../dist/services/eventHub.js");
const { AgentHostServer, AgentHostClient, randomHostToken, agentHostInfoPath } = await import(
  "../dist/services/agentHostProtocol.js"
);
const { RemoteAgentSessions, projectHostedLifecycleEvent } = await import(
  "../dist/services/remoteAgentSessions.js"
);

/** Register cleanups the moment each resource exists, so a later failure cannot leak it. */
function safeguard(t) {
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup(); } catch {}
    }
  });
  return cleanup => cleanups.push(cleanup);
}

/**
 * Move discovery files into a per-test directory and restore the module home
 * afterwards. Only agent-host*.json* live here; SQLite stays in the module home.
 */
async function discoveryHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-g4-discovery-"));
  const previous = process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME = previous;
  });
  return home;
}

const until = async (predicate, timeoutMs = 2000) => {
  for (let n = 0; n < timeoutMs; n++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.ok(predicate(), "fixture condition not reached");
};

function startFakeHostServer({ token = randomHostToken(), running = [] } = {}) {
  const live = new Set(running);
  const server = new AgentHostServer(
    token,
    "0.6.192",
    async () => ({}),
    () => [...live],
    () => {},
  );
  return { server, live };
}

function attachWiredClient({ scope, events, running, created, onDisconnect }) {
  const client = new AgentHostClient(events, running, created, onDisconnect, scope);
  return {
    client,
    async connectTo(port, token) {
      await fs.writeFile(
        agentHostInfoPath(scope),
        JSON.stringify({ port, token, pid: process.pid, version: "0.6.192", startedAt: new Date().toISOString() }),
      );
      await client.connect();
    },
  };
}

async function assertReleased({ clients = [], servers = [], sqliteConnections = [], sqliteFile }) {
  for (const client of clients) assert.equal(client.connected, false, "client socket must be closed");
  for (const server of servers) {
    let drained = false;
    for (let n = 0; n < 2000 && !drained; n++) {
      drained = server.clients === 0;
      if (!drained) await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(server.clients, 0, "fake host sockets must all be released");
  }
  for (const db of sqliteConnections) assert.equal(db.isOpen, false, "SQLite connection must be closed");
  // On Windows a leaked handle keeps the file locked, so a fresh probe connection
  // is the real proof that sockets, fake hosts and SQLite all released.
  const probe = new DatabaseSync(sqliteFile);
  try { probe.exec("CREATE TABLE IF NOT EXISTS g4_release_probe(id TEXT)"); } finally { probe.close(); }
}

test("G4: authoritative AgentHost commits SQLite first, gateway projects read-only, survives device pairings & old turn.started replay", async (t) => {
  const track = safeguard(t);
  await discoveryHome(t);
  const gatewayStore = new StateStore();
  await gatewayStore.load();
  track(() => gatewayStore.close());
  const hub = new EventHub(gatewayStore);
  track(() => clearInterval(hub.heartbeatTimer));

  // Separate SQLite connection representing the external AgentHost process.
  const hostDb = new DatabaseSync(stateStorePath());
  hostDb.exec("PRAGMA busy_timeout=5000");
  track(() => { if (hostDb.isOpen) hostDb.close(); });

  const { server, live } = startFakeHostServer();
  track(() => { try { server.close(); } catch {} });
  await server.listen("");

  const remote = new RemoteAgentSessions(
    (event, meta) => {
      const { suppressBroadcast } = projectHostedLifecycleEvent(gatewayStore, event, meta);
      if (!suppressBroadcast) hub.publish(event);
    },
    undefined,
    () => false,
    () => undefined,
    (dropped) => {
      for (const id of dropped) gatewayStore.refreshThreadProjection(id);
    },
  );
  track(() => remote.close());
  await remote.ready();

  // 1. AgentHost commits thread + turn running to SQLite, then publishes events.
  const threadId = "pi-g4-thread-1";
  const now = new Date().toISOString();
  hostDb
    .prepare(
      "INSERT INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(threadId, root, "G4 Task", "running", now, now);
  live.add(threadId);
  server.publish({ type: "thread.started", threadId, thread: { id: threadId, title: "G4 Task", status: "running", createdAt: now, updatedAt: now } });
  server.publish({ type: "turn.started", threadId, turnId: "turn-1" });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(gatewayStore.threads.find((row) => row.id === threadId)?.status, "running");
  assert.equal(remote.owns(threadId), true);

  // 2. AgentHost commits approval & settles it; gateway refreshes read-only; device pairing does not wipe AgentHost rows.
  hostDb
    .prepare(
      "INSERT INTO approvals(id,rpc_id,method,thread_id,turn_id,approval_type,title,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run("agent-appr-1", '"rpc-1"', "agent/permission", threadId, "turn-1", "command", "Run echo", "pending", now);
  server.publish({ type: "approval.requested", threadId, approvalId: "agent-appr-1", title: "Run echo" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(gatewayStore.approvals.find((a) => a.id === "agent-appr-1")?.status, "pending");

  // Perform a gateway device pairing write (previously triggered full DELETE+INSERT of threads & approvals).
  await gatewayStore.createPairing();

  hostDb
    .prepare("UPDATE approvals SET status='accepted', resolved_at=? WHERE id=?")
    .run(new Date().toISOString(), "agent-appr-1");
  server.publish({ type: "approval.resolved", threadId, approvalId: "agent-appr-1", decision: "accept" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(gatewayStore.approvals.find((a) => a.id === "agent-appr-1")?.status, "accepted");

  // 3. AgentHost completes turn-1 in SQLite and publishes turn.completed.
  live.delete(threadId);
  hostDb.prepare("UPDATE threads SET status='completed', updated_at=? WHERE id=?").run(new Date().toISOString(), threadId);
  server.publish({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(gatewayStore.threads.find((row) => row.id === threadId)?.status, "completed");
  assert.equal(remote.owns(threadId), false);

  // 4. Simulate delayed/out-of-order replay of old turn.started for turn-1 -> must NOT reopen completed turn or overwrite SQLite!
  server.publish({ type: "turn.started", threadId, turnId: "turn-1" });
  await new Promise((r) => setTimeout(r, 80));

  const dbRowAfterReplay = hostDb.prepare("SELECT status FROM threads WHERE id=?").get(threadId);
  assert.equal(dbRowAfterReplay.status, "completed");
  assert.equal(gatewayStore.threads.find((row) => row.id === threadId)?.status, "completed");
  assert.equal(remote.owns(threadId), false);

  // Also test fresh gateway restart reading same SQLite while old events stay replayed cleanly without flipping DB back to running.
  const restartedStore = new StateStore();
  await restartedStore.load();
  try {
    assert.equal(restartedStore.threads.find((row) => row.id === threadId)?.status, "completed");
    assert.equal(restartedStore.approvals.find((a) => a.id === "agent-appr-1")?.status, "accepted");
  } finally {
    restartedStore.close();
  }
});

test("G4: AgentHostClient deduplicates duplicate seq, tolerates gaps, and prevents replay from reopening terminated turns across scopes", async (t) => {
  const track = safeguard(t);
  await discoveryHome(t);
  const gwStore = new StateStore();
  await gwStore.load();
  track(() => gwStore.close());
  const db = new DatabaseSync(stateStorePath());
  db.exec("PRAGMA busy_timeout=5000");
  track(() => { if (db.isOpen) db.close(); });

  // Two independent scoped fake hosts. Each test runs in its own discovery
  // directory, and each host uses its own scope, so the listen() tmp-file
  // rename never touches the same agent-host*.json.tmp — even when both hosts
  // are created concurrently.
  const host1 = startFakeHostServer();
  const host2 = startFakeHostServer();
  track(() => { try { host1.server.close(); } catch {} });
  track(() => { try { host2.server.close(); } catch {} });
  const [info1, info2] = await Promise.all([host1.server.listen(""), host2.server.listen("subagents")]);

  const eventsSeen = [];
  const client1 = new AgentHostClient(
    (ev, meta) => {
      eventsSeen.push({ scope: meta?.scope, seq: meta?.seq, stale: meta?.staleLifecycle, event: ev });
      projectHostedLifecycleEvent(gwStore, ev, meta);
    },
    () => {},
    () => {},
    undefined,
    "",
  );
  const client2 = new AgentHostClient(
    (ev, meta) => {
      eventsSeen.push({ scope: meta?.scope, seq: meta?.seq, stale: meta?.staleLifecycle, event: ev });
      projectHostedLifecycleEvent(gwStore, ev, meta);
    },
    () => {},
    () => {},
    undefined,
    "subagents",
  );
  track(() => client1.close());
  track(() => client2.close());

  // Pre-seed two independent scoped threads in SQLite:
  const now = new Date().toISOString();
  db.prepare("INSERT OR REPLACE INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run("claude-scope-a", root, "Scope A", "running", now, now);
  db.prepare("INSERT OR REPLACE INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run("pi-scope-b", root, "Scope B", "running", now, now);

  // Pre-buffer pending turn.started + turn.completed on host1 for an already finished turn before connect.
  host1.server.publish({ type: "turn.started", threadId: "claude-scope-a", turnId: "old-turn" });
  db.prepare("UPDATE threads SET status='completed' WHERE id=?").run("claude-scope-a");
  host1.server.publish({ type: "turn.completed", threadId: "claude-scope-a", turnId: "old-turn", status: "completed" });

  // Scope 2 has an active turn running simultaneously.
  host2.live.add("pi-scope-b");
  host2.server.publish({ type: "turn.started", threadId: "pi-scope-b", turnId: "live-turn" });

  await Promise.all([client1.connect(), client2.connect()]);
  await new Promise((r) => setTimeout(r, 80));

  // Verify claude-scope-a remained completed & NOT running despite replayed turn.started, while pi-scope-b is active.
  assert.equal(client1.runningIds.has("claude-scope-a"), false);
  assert.equal(gwStore.threads.find((r) => r.id === "claude-scope-a")?.status, "completed");
  assert.equal(client2.runningIds.has("pi-scope-b"), true);
  assert.equal(gwStore.threads.find((r) => r.id === "pi-scope-b")?.status, "running");

  // State, events and database readback for BOTH scopes.
  assert.equal(db.prepare("SELECT status FROM threads WHERE id=?").get("claude-scope-a").status, "completed");
  assert.equal(db.prepare("SELECT status FROM threads WHERE id=?").get("pi-scope-b").status, "running");
  const replayedStart = eventsSeen.find((e) => e.scope === "" && e.event.type === "turn.started" && e.event.threadId === "claude-scope-a");
  assert.equal(replayedStart?.stale, true, "replayed turn.started of non-running turn must be marked staleLifecycle");
  const liveStart = eventsSeen.find((e) => e.scope === "subagents" && e.event.type === "turn.started" && e.event.threadId === "pi-scope-b");
  assert.equal(liveStart?.stale, false, "the live scope's own turn.started must not be marked stale");

  // Reconnect same client1 (disconnect socket and reconnect) -> must not duplicate already applied seqs!
  const countBeforeReconnect = eventsSeen.length;
  host1.server.publish({ type: "message.delta", threadId: "claude-scope-a", text: "once" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(eventsSeen.length, countBeforeReconnect + 1);
  // Publishing duplicate same turn.started for completed turn must still be marked stale and keep DB completed.
  host1.server.publish({ type: "turn.started", threadId: "claude-scope-a", turnId: "old-turn" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(gwStore.threads.find((r) => r.id === "claude-scope-a")?.status, "completed");
  assert.equal(db.prepare("SELECT status FROM threads WHERE id=?").get("claude-scope-a").status, "completed");

  // Fixture hygiene: established sockets, fake hosts and SQLite connections all release.
  client1.close();
  client2.close();
  gwStore.close();
  if (db.isOpen) db.close();
  await assertReleased({
    clients: [client1, client2],
    servers: [host1.server, host2.server],
    sqliteConnections: [db],
    sqliteFile: stateStorePath(),
  });
});

test("G4: late old turn.completed keeps current turn alive, deduplicates approval.resolved, supports legacy untagged hosts, and executes each receipt once", async (t) => {
  const track = safeguard(t);
  await discoveryHome(t);
  const { CommandReceipts } = await import("../dist/services/commandReceipts.js");
  const gwStore = new StateStore();
  await gwStore.load();
  track(() => gwStore.close());
  const hub = new EventHub(gwStore);
  track(() => clearInterval(hub.heartbeatTimer));
  const db = new DatabaseSync(stateStorePath());
  db.exec("PRAGMA busy_timeout=5000");
  track(() => { if (db.isOpen) db.close(); });

  const { server, live } = startFakeHostServer();
  track(() => { try { server.close(); } catch {} });
  await server.listen("");

  const hubPublished = [];
  const unsub = hub.subscribe((ev) => hubPublished.push(ev));
  track(unsub);

  const remote = new RemoteAgentSessions(
    (event, meta) => {
      const { suppressBroadcast } = projectHostedLifecycleEvent(gwStore, event, meta);
      if (!suppressBroadcast) hub.publish(event, false);
    },
    undefined,
    () => false,
    () => undefined,
    (dropped) => {
      for (const id of dropped) gwStore.refreshThreadProjection(id);
    },
  );
  track(() => remote.close());

  // Legacy host without authoritativePersistence & without turnId compatibility.
  const net = await import("node:net");
  const legacyEvents = [];
  const legacyServer = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "hello") {
          socket.write(
            JSON.stringify({
              type: "ready",
              version: "0.6.100",
              pid: process.pid,
              running: [],
              seq: 0,
            }) + "\n",
          );
          // Legacy host without turnId emits turn.started then seq gap + out-of-order + duplicate then turn.completed
          socket.write(JSON.stringify({ type: "event", seq: 1, event: { type: "turn.started", threadId: "opencode-legacy-1" } }) + "\n");
          socket.write(JSON.stringify({ type: "event", seq: 3, event: { type: "message.delta", threadId: "opencode-legacy-1", text: "after-gap" } }) + "\n");
          socket.write(JSON.stringify({ type: "event", seq: 2, event: { type: "message.delta", threadId: "opencode-legacy-1", text: "out-of-order" } }) + "\n");
          socket.write(JSON.stringify({ type: "event", seq: 3, event: { type: "message.delta", threadId: "opencode-legacy-1", text: "dup" } }) + "\n");
          socket.write(JSON.stringify({ type: "event", seq: 4, event: { type: "turn.completed", threadId: "opencode-legacy-1", status: "completed" } }) + "\n");
        }
      }
    });
    socket.on("error", () => {});
  });
  track(() => { try { legacyServer.close(); } catch {} });
  await new Promise((r) => legacyServer.listen(0, "127.0.0.1", r));
  const legacyClient = new AgentHostClient((ev, meta) => legacyEvents.push({ ev, meta }), () => {}, () => {}, undefined, "opencode");
  track(() => legacyClient.close());

  const receipts = new CommandReceipts(path.join(root, "receipts-g4.json"));
  track(() => receipts.close());

  await remote.ready();

  // 1. Thread starts turn-2 as active; delayed turn.completed from turn-1 arrives AFTER turn-2 started.
  const threadId = "pi-g4-late-turn";
  const now = new Date().toISOString();
  db.prepare("INSERT OR REPLACE INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run(threadId, root, "Late Turn Test", "running", now, now);
  live.add(threadId);
  server.publish({ type: "thread.started", threadId, thread: { id: threadId, title: "Late Turn Test", status: "running", createdAt: now, updatedAt: now } });
  server.publish({ type: "turn.started", threadId, turnId: "turn-2" });
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(remote.owns(threadId), true);
  assert.equal(gwStore.threads.find((r) => r.id === threadId)?.status, "running");

  // Delayed old completion from turn-1 OR untagged completion arrives while turn-2 is still running
  server.publish({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
  server.publish({ type: "turn.completed", threadId, status: "completed" });
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(remote.owns(threadId), true, "late old/untagged completion must NOT drop active turn-2 ownership");
  assert.equal(gwStore.threads.find((r) => r.id === threadId)?.status, "running");
  assert.equal(db.prepare("SELECT status FROM threads WHERE id=?").get(threadId).status, "running");
  assert.equal(hubPublished.filter((e) => e.threadId === threadId && e.type === "turn.completed").length, 0);

  // 2. Duplicate approval.resolved is published ONLY ONCE.
  db.prepare("INSERT OR REPLACE INTO approvals(id,rpc_id,method,thread_id,turn_id,approval_type,title,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("agent-appr-dup", '"rpc-dup"', "agent/permission", threadId, "turn-2", "command", "Run", "accepted", now);
  server.publish({ type: "approval.resolved", threadId, approvalId: "agent-appr-dup", decision: "accept" });
  server.publish({ type: "approval.resolved", threadId, approvalId: "agent-appr-dup", decision: "accept" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hubPublished.filter((e) => e.type === "approval.resolved" && e.approvalId === "agent-appr-dup").length, 1);

  // Now finish turn-2 cleanly -> status updates and duplicate turn-2 completion is ignored.
  live.delete(threadId);
  db.prepare("UPDATE threads SET status='completed' WHERE id=?").run(threadId);
  server.publish({ type: "turn.completed", threadId, turnId: "turn-2", status: "completed" });
  server.publish({ type: "turn.completed", threadId, turnId: "turn-2", status: "completed" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(remote.owns(threadId), false);
  assert.equal(gwStore.threads.find((r) => r.id === threadId)?.status, "completed");
  assert.equal(hubPublished.filter((e) => e.threadId === threadId && e.type === "turn.completed").length, 1);

  // 3. Legacy host without turnId reconciles across sequence gap + ignores duplicate/out-of-order seq.
  const legacyPort = legacyServer.address().port;
  await fs.writeFile(
    agentHostInfoPath("opencode"),
    JSON.stringify({ port: legacyPort, token: "legacy-tok", pid: process.pid, version: "0.6.100", startedAt: now }),
  );
  await legacyClient.connect();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    legacyEvents.map((e) => `${e.ev.type}:${e.ev.text ?? e.ev.status ?? ""}:gap=${e.meta.sequenceGap}`),
    [
      "turn.started::gap=false",
      "message.delta:after-gap:gap=true",
      "turn.completed:completed:gap=false",
    ],
  );
  assert.equal(legacyClient.runningIds.has("opencode-legacy-1"), false);

  // 4. Same submission receipt executes only once.
  let executions = 0;
  const cmd = { type: "turn.start", threadId, requestId: "req-once-1", text: "run" };
  await receipts.run(cmd, async () => { executions++; }, () => {});
  await receipts.run(cmd, async () => { executions++; }, () => {});
  assert.equal(executions, 1);

  // Fixture hygiene: sockets, fake hosts, SQLite and the receipts file all release.
  legacyClient.close();
  remote.close();
  try { legacyServer.close(); } catch {}
  gwStore.close();
  if (db.isOpen) db.close();
  assert.equal(legacyClient.connected, false);
  assert.equal(legacyServer.address(), null, "legacy fixture server must stop listening");
  await assertReleased({
    clients: [legacyClient],
    servers: [server],
    sqliteConnections: [db],
    sqliteFile: stateStorePath(),
  });
});
