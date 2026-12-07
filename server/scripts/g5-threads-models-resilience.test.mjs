import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { buildSidebarThreadsResponse, nativeSidebarAgents, sidebarPageQuery } from "../dist/services/sidebarPage.js";
import { SidebarDeltaCache } from "../dist/services/sidebarDelta.js";
import { listThreadsWithSources, resetThreadSourcesCache } from "../dist/services/codexSessions.js";
import { registerModelDirectory } from "../dist/routes/modelDirectory.js";

const isolatedHome = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-g5-test-"));
const savedEnv = {
  CODEX_HOME: process.env.CODEX_HOME,
  CODEX_MOBILE_CONTROL_HOME: process.env.CODEX_MOBILE_CONTROL_HOME,
  USERPROFILE: process.env.USERPROFILE,
};
process.env.CODEX_HOME = isolatedHome;
process.env.CODEX_MOBILE_CONTROL_HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(isolatedHome, { recursive: true, force: true });
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeThread(id, updatedAt, extra = {}) {
  return {
    id,
    title: `Title ${id}`,
    projectPath: "F:/Workspace/Alpha",
    status: "idle",
    unread: false,
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt,
    completedAt: Date.parse(updatedAt) || 1,
    ...extra,
  };
}

function buildQ0Fixture() {
  const tDesk = Date.parse("2026-11-18T10:10:00.000Z");
  const tArch = Date.parse("2026-11-18T09:00:00.000Z");
  const desktopThreads = [
    {
      id: "codex-desk-1",
      title: "Desktop Codex 1",
      cwd: "F:/Workspace/Alpha",
      archived: false,
      has_user_event: 1,
      created_at_ms: tDesk,
      updated_at_ms: tDesk,
      recency_at_ms: tDesk,
    },
    {
      id: "codex-arch-1",
      title: "Archived Codex 1",
      cwd: "F:/Workspace/Alpha",
      archived: true,
      has_user_event: 1,
      created_at_ms: tArch,
      updated_at_ms: tArch,
      recency_at_ms: tArch,
    },
  ];
  const codexIndexed = [
    makeThread("codex-desk-1", "2026-11-18T10:10:00.000Z", { title: "Desktop Codex 1", pinnedIndex: 0 }),
    makeThread("codex-idx-2", "2026-11-18T10:05:00.000Z", { projectPath: "F:/Workspace/Beta" }),
    makeThread("codex-idx-3", "2026-11-18T10:01:00.000Z", { status: "running" }),
  ];
  const zcodeList = [
    { thread: makeThread("zcode-1", "2026-11-18T10:08:00.000Z", { unread: true }) },
    { thread: makeThread("zcode-2", "2026-11-18T09:50:00.000Z", { projectPath: "F:/Workspace/Beta" }) },
  ];
  const claudeList = [
    { thread: makeThread("claude-desktop-1", "2026-11-18T10:07:00.000Z") },
  ];
  const deepseekList = [
    { thread: makeThread("deepseek-1", "2026-11-18T10:06:00.000Z", { unread: true }) },
  ];
  // Mix antigravity CLI + AGY desktop + filler stored threads
  const storedThreads = [
    makeThread("antigravity-cli-1", "2026-11-18T10:09:00.000Z"),
    makeThread("antigravity-desk-1", "2026-11-18T10:04:00.000Z"),
    makeThread("antigravity-beta-1", "2026-11-18T10:03:00.000Z", { projectPath: "F:/Workspace/Beta" }),
    makeThread("pi-1", "2026-11-18T10:02:00.000Z"),
  ];
  const agyMetaMap = new Map([
    ["antigravity-cli-1", { session: "cli-session-1", transport: "cli" }],
    ["antigravity-desk-1", { transport: "desktop", model: "antigravity::desktop/gemini-4-argon" }],
    ["antigravity-beta-1", { session: "cli-session-beta", transport: "cli" }],
  ]);
  const goalsMap = new Map([
    ["codex-desk-1", { threadId: "codex-desk-1", objective: "Q0 Goal", state: "running" }],
  ]);

  return {
    desktopSnapshot: {
      pinned: ["codex-desk-1"],
      threads: desktopThreads,
      projects: [{ id: "p-alpha", path: "F:/Workspace/Alpha", name: "Alpha" }],
      archived: ["codex-arch-1"],
      threadsLoaded: true,
      pinsAuthoritative: true,
    },
    codexIndexed,
    zcodeList,
    claudeList,
    deepseekList,
    storedThreads,
    agyMetaMap,
    goalsMap,
  };
}

beforeEach(() => {
  resetThreadSourcesCache();
});

test("Q0 fixed mixed fixture: pre-filtering eliminates unnecessary AGY meta queries, preserves pin/archive/harness/goal, and measures P95", async () => {
  const fx = buildQ0Fixture();
  let metaBatchCalls = 0;
  let lastMetaBatchIds = [];
  const deltaCache = new SidebarDeltaCache();

  async function runQuery(rawQuery) {
    const t0 = performance.now();
    const query = sidebarPageQuery.parse(rawQuery);
    const included = new Set(query.include?.split(",").filter(Boolean) || []);
    const nativeAgents = nativeSidebarAgents(query.agent, included);

    let sourceMs = 0;
    let mergeMs = 0;
    const tSrc0 = performance.now();
    const resp = await buildSidebarThreadsResponse(query, {
      listSources: async () => {
        const res = await listThreadsWithSources(fx.storedThreads, false, [], nativeAgents, {
          budgetMs: 250,
          desktop: async () => fx.desktopSnapshot,
          codexIndex: async () => fx.codexIndexed,
          zcode: async () => fx.zcodeList,
          claude: async () => fx.claudeList,
          deepseek: async () => fx.deepseekList,
        });
        sourceMs = performance.now() - tSrc0;
        return res;
      },
      cloudList: async () => ({ threads: [], error: "", status: "fresh" }),
      cloudSnapshotsList: async () => [],
      isHidden: () => false,
      sideParent: () => undefined,
      ownsThread: (id) => id === "antigravity-desk-1",
      linkedTask: () => undefined,
      readAgentMetaBatch: (ids) => {
        metaBatchCalls++;
        lastMetaBatchIds = [...ids];
        const out = new Map();
        for (const id of ids) {
          if (fx.agyMetaMap.has(id)) out.set(id, fx.agyMetaMap.get(id));
        }
        return out;
      },
      hasAgentHistoryBatch: () => new Set(),
      readStatus: (t) => t.status,
      withReadState: async (rows) => rows.map((t) => ({ ...t })),
      readGoals: () => fx.goalsMap,
      deltaCache,
      agyIsConfirmedDeleted: () => false,
      agyIsUnavailableMirror: () => false,
    });
    const totalMs = performance.now() - t0;
    mergeMs = Math.max(0, totalMs - sourceMs);
    return { resp, totalMs, sourceMs, mergeMs };
  }

  // 1) Filter by non-AGY agent: zero AGY meta queries
  metaBatchCalls = 0;
  const codexOnly = await runQuery({ agent: "codex" });
  assert.equal(metaBatchCalls, 0);
  assert.deepEqual(
    codexOnly.resp.threads.map((t) => t.id),
    ["codex-desk-1", "codex-idx-2", "codex-idx-3"],
  );
  assert.equal(codexOnly.resp.threads[0].pinnedIndex, 1);
  assert.equal(codexOnly.resp.threads[0].goal?.objective, "Q0 Goal");
  assert(!codexOnly.resp.threads.some((t) => t.id === "codex-arch-1"));

  // 2) Unfiltered full query: exactly 1 batch meta query across surviving antigravity-* rows
  metaBatchCalls = 0;
  const full = await runQuery({ limit: "20" });
  assert.equal(metaBatchCalls, 1);
  assert.equal(lastMetaBatchIds.length, 3);
  const agyCli = full.resp.threads.find((t) => t.id === "antigravity-cli-1");
  const agyDesk = full.resp.threads.find((t) => t.id === "antigravity-desk-1");
  assert.equal(agyCli?.harness, "antigravity");
  assert.equal(agyDesk?.harness, "agy-desktop");
  assert.deepEqual(full.resp.pendingSources, []);

  // 3) Agent filters separate CLI vs Desktop AGY
  const agyCliFilter = await runQuery({ agent: "antigravity" });
  assert.deepEqual(
    agyCliFilter.resp.threads.map((t) => t.id),
    ["antigravity-cli-1", "antigravity-beta-1"],
  );
  const agyDeskFilter = await runQuery({ agent: "agy-desktop" });
  assert.deepEqual(agyDeskFilter.resp.threads.map((t) => t.id), ["antigravity-desk-1"]);

  // 4) Project filter narrows candidates BEFORE AGY batch lookup
  metaBatchCalls = 0;
  const projectFilter = await runQuery({ project: path.normalize("F:/Workspace/Beta") });
  assert.equal(metaBatchCalls, 1);
  assert.deepEqual(lastMetaBatchIds, ["antigravity-beta-1"]);
  assert.deepEqual(
    projectFilter.resp.threads.map((t) => t.id),
    ["codex-idx-2", "antigravity-beta-1", "zcode-2"],
  );

  // 5) Unread filter
  const unreadFilter = await runQuery({ filter: "unread" });
  assert.deepEqual(
    unreadFilter.resp.threads.map((t) => t.id),
    ["zcode-1", "deepseek-1"],
  );

  // 6) Delta query returns compact delta on unchanged poll and records P95 timing
  const d1 = await runQuery({ limit: "20", delta: "1" });
  assert.ok(d1.resp.sidebarRevision);
  const latencies = [];
  for (let i = 0; i < 20; i++) {
    const r = await runQuery({ limit: "20", delta: "1", since: d1.resp.sidebarRevision });
    assert.equal(r.resp.sidebarDelta, true);
    assert.deepEqual(r.resp.changed, {});
    assert.deepEqual(r.resp.removed, {});
    latencies.push(r.totalMs);
  }
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95) - 1] ?? latencies.at(-1);
  const slowest = latencies.at(-1);
  assert.ok(p95 < 50, `Expected warm Q0 P95 < 50ms, got ${p95.toFixed(2)}ms`);
  console.log(
    `G5 Q0 benchmark: full=${full.totalMs.toFixed(2)}ms (src=${full.sourceMs.toFixed(2)}ms merge=${full.mergeMs.toFixed(2)}ms) P95=${p95.toFixed(2)}ms max=${slowest.toFixed(2)}ms`,
  );
});

test("G5 slow/failing source isolation: healthy sources stay available, cold/delta clients never see fake deletions, recovery refreshes state", async () => {
  const fx = buildQ0Fixture();
  const zcodeGate = deferred();
  const desktopGate = deferred();
  const readySources = [];
  const deltaCache = new SidebarDeltaCache();

  // Seed a healthy storedThreads SQLite pre-cache including previously known zcode-1 and codex-desk-1
  const storedPreCache = [
    makeThread("zcode-1", "2026-11-18T10:08:00.000Z", { title: "Cached ZCode 1" }),
    makeThread("codex-desk-1", "2026-11-18T10:10:00.000Z", { title: "Cached Codex 1" }),
  ];

  // Establish baseline delta revision while all sources are fast/fresh
  const initialDelta = await buildSidebarThreadsResponse(sidebarPageQuery.parse({ limit: "20", delta: "1" }), {
    listSources: () =>
      listThreadsWithSources(storedPreCache, false, [], ["claude", "deepseek", "zcode"], {
        budgetMs: 80,
        desktop: async () => fx.desktopSnapshot,
        codexIndex: async () => fx.codexIndexed,
        zcode: async () => fx.zcodeList,
        claude: async () => fx.claudeList,
        deepseek: async () => fx.deepseekList,
      }),
    cloudList: async () => ({ threads: [], error: "", status: "fresh" }),
    cloudSnapshotsList: async () => [],
    isHidden: () => false,
    sideParent: () => undefined,
    ownsThread: () => false,
    linkedTask: () => undefined,
    readAgentMetaBatch: () => new Map(),
    hasAgentHistoryBatch: () => new Set(),
    readStatus: (t) => t.status,
    withReadState: async (rows) => rows.map((t) => ({ ...t })),
    readGoals: () => new Map(),
    deltaCache,
  });
  const baseRevision = initialDelta.sidebarRevision;
  assert.ok(initialDelta.threads.some((t) => t.id === "zcode-1"));

  // Now clear source snapshot cache and inject hanging desktop + slow zcode + failing deepseek + fast claude/codexIndex
  resetThreadSourcesCache();
  const started = performance.now();
  const degraded = await buildSidebarThreadsResponse(
    sidebarPageQuery.parse({ limit: "20", delta: "1", since: baseRevision }),
    {
      listSources: () =>
        listThreadsWithSources(storedPreCache, true, [], ["claude", "deepseek", "zcode"], {
          budgetMs: 60,
          desktop: async () => {
            await desktopGate.promise;
            return fx.desktopSnapshot;
          },
          codexIndex: async () => fx.codexIndexed,
          zcode: async () => {
            await zcodeGate.promise;
            return fx.zcodeList;
          },
          claude: async () => fx.claudeList,
          deepseek: async () => {
            throw new Error("deepseek sqlite busy");
          },
          onBackgroundReady: (src) => readySources.push(src),
        }),
      cloudList: async () => ({ threads: [], error: "cloud offline", status: "unavailable" }),
      cloudSnapshotsList: async () => [],
      isHidden: () => false,
      sideParent: () => undefined,
      ownsThread: () => false,
      linkedTask: () => undefined,
      readAgentMetaBatch: () => new Map(),
      hasAgentHistoryBatch: () => new Set(),
      readStatus: (t) => t.status,
      withReadState: async (rows) => rows.map((t) => ({ ...t })),
      readGoals: () => new Map(),
      deltaCache,
    },
  );
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 400, `Bounded response took too long: ${elapsed.toFixed(1)}ms`);
  assert.equal(degraded.sourceStates.claude.status, "fresh");
  assert.equal(degraded.sourceStates.zcode.status, "refreshing");
  assert.equal(degraded.sourceStates.deepseek.status, "unavailable");
  assert.match(degraded.sourceStates.deepseek.error, /sqlite busy/);
  assert.equal(degraded.sourceStates.cloud.status, "unavailable");
  assert.ok(degraded.pendingSources.includes("zcode"));

  // Critically: neither zcode-2 (temporarily absent while zcode is refreshing) nor deepseek-1
  // should be reported in `removed.threads` for delta clients!
  assert.equal((degraded.removed?.threads ?? []).includes("zcode-2"), false);
  assert.equal((degraded.removed?.threads ?? []).includes("deepseek-1"), false);

  // Old (non-delta) client still gets healthy claude + codexIndex + stored pre-cache zcode-1
  const oldClientView = await buildSidebarThreadsResponse(sidebarPageQuery.parse({ limit: "20" }), {
    listSources: () =>
      listThreadsWithSources(storedPreCache, false, [], ["claude", "deepseek", "zcode"], {
        budgetMs: 60,
        desktop: async () => {
          await desktopGate.promise;
          return fx.desktopSnapshot;
        },
        codexIndex: async () => fx.codexIndexed,
        zcode: async () => {
          await zcodeGate.promise;
          return fx.zcodeList;
        },
        claude: async () => fx.claudeList,
        deepseek: async () => {
          throw new Error("deepseek sqlite busy");
        },
      }),
    cloudList: async () => ({ threads: [], error: "", status: "fresh" }),
    cloudSnapshotsList: async () => [],
    isHidden: () => false,
    sideParent: () => undefined,
    ownsThread: () => false,
    linkedTask: () => undefined,
    readAgentMetaBatch: () => new Map(),
    hasAgentHistoryBatch: () => new Set(),
    readStatus: (t) => t.status,
    withReadState: async (rows) => rows.map((t) => ({ ...t })),
    readGoals: () => new Map(),
    deltaCache,
  });
  const oldIds = oldClientView.threads.map((t) => t.id);
  assert.ok(oldIds.includes("claude-desktop-1"));
  assert.ok(oldIds.includes("codex-idx-2"));
  assert.ok(oldIds.includes("zcode-1"), "pre-cached zcode thread must remain visible while zcode refreshes");

  // Unblock slow sources and let background refresh finish
  desktopGate.resolve();
  zcodeGate.resolve();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(readySources.includes("zcode"));
  assert.ok(readySources.includes("codex"));

  // Next poll picks up fresh zcode-2 and fresh status immediately
  const recovered = await buildSidebarThreadsResponse(sidebarPageQuery.parse({ limit: "20" }), {
    listSources: () =>
      listThreadsWithSources(storedPreCache, false, [], ["claude", "deepseek", "zcode"], {
        budgetMs: 60,
        desktop: async () => fx.desktopSnapshot,
        codexIndex: async () => fx.codexIndexed,
        zcode: async () => fx.zcodeList,
        claude: async () => fx.claudeList,
        deepseek: async () => fx.deepseekList,
      }),
    cloudList: async () => ({ threads: [], error: "", status: "fresh" }),
    cloudSnapshotsList: async () => [],
    isHidden: () => false,
    sideParent: () => undefined,
    ownsThread: () => false,
    linkedTask: () => undefined,
    readAgentMetaBatch: () => new Map(),
    hasAgentHistoryBatch: () => new Set(),
    readStatus: (t) => t.status,
    withReadState: async (rows) => rows.map((t) => ({ ...t })),
    readGoals: () => new Map(),
    deltaCache,
  });
  assert.equal(recovered.sourceStates.zcode.status, "fresh");
  assert.ok(recovered.threads.some((t) => t.id === "zcode-2"));
});

test("G5 modelDirectory: Pi catalog obeys partial=1 budget and matches capabilities strictly per model ID", async () => {
  const gate = deferred();
  let piCalls = 0;
  const piModels = [
    {
      model: "pi::alpha",
      displayName: "Pi Alpha",
      supportedReasoningEfforts: [],
    },
    {
      model: "pi::beta",
      displayName: "Pi Beta",
      supportedReasoningEfforts: [],
    },
  ];
  const backends = [{ agent: "pi", installed: true, available: true, reason: "" }];
  const agents = {
    models: async () => piModels,
    backends: async () => backends,
    pickerCatalog: async () => ({ models: piModels, backends, pending: [] }),
  };
  const codex = {
    request: async () => ({
      data: [{ model: "gpt-6.1-sol", displayName: "Sol", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
    }),
  };

  const app = Fastify();
  registerModelDirectory(app, codex, agents, undefined, {
    budgetMs: 40,
    piStamp: () => "stamp-v1",
    readPiCatalog: async () => {
      piCalls++;
      await gate.promise;
      return {
        // Notice only pi::alpha returns reasoning effort metadata; pi::beta must NOT inherit alpha's capabilities!
        models: [
          {
            model: "pi::alpha",
            displayName: "Pi Alpha",
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
        ],
        supportsImages: true,
        supportsPlanMode: false,
        supportedCommands: [],
      };
    },
  });

  try {
    const t0 = performance.now();
    const first = await app.inject("/api/models?agents=all&partial=1");
    assert.equal(first.statusCode, 200);
    const firstMs = performance.now() - t0;
    assert.ok(firstMs < 500, `Expected partial models response < 500ms, got ${firstMs.toFixed(1)}ms`);

    const body1 = first.json();
    assert.ok(body1.pending.includes("pi"));
    assert.ok(body1.models.some((m) => m.model === "gpt-6.1-sol"));
    assert.ok(body1.models.some((m) => m.model === "pi::alpha"));
    assert.equal(piCalls, 1);

    // Resolve slow Pi read in background
    gate.resolve();
    await new Promise((r) => setTimeout(r, 30));

    const second = await app.inject("/api/models?agents=all&partial=1");
    assert.equal(second.statusCode, 200);
    const body2 = second.json();
    assert.equal(body2.pending.includes("pi"), false);

    const alpha = body2.models.find((m) => m.model === "pi::alpha");
    const beta = body2.models.find((m) => m.model === "pi::beta");
    assert.equal(alpha.defaultReasoningEffort, "high");
    assert.deepEqual(
      alpha.supportedReasoningEfforts.map((e) => e.reasoningEffort),
      ["low", "high"],
    );
    assert.equal(beta.defaultReasoningEffort, undefined);
    assert.deepEqual(beta.supportedReasoningEfforts, []);
  } finally {
    gate.resolve();
    await app.close();
  }
});
