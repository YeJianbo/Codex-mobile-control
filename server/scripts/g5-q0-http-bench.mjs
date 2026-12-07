import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import Fastify from "fastify";

const home = await fs.mkdtemp(path.join(os.tmpdir(), "cmc-g5-q0-bench-"));
const savedEnv = {
  CODEX_HOME: process.env.CODEX_HOME,
  CODEX_MOBILE_CONTROL_HOME: process.env.CODEX_MOBILE_CONTROL_HOME,
  USERPROFILE: process.env.USERPROFILE,
};
process.env.CODEX_HOME = home;
process.env.CODEX_MOBILE_CONTROL_HOME = home;
process.env.USERPROFILE = home;

const { StateStore } = await import("../dist/services/stateStore.js");
const { SidebarDeltaCache } = await import("../dist/services/sidebarDelta.js");
const { buildSidebarThreadsResponse, nativeSidebarAgents, sidebarPage, sidebarPageQuery } = await import(
  "../dist/services/sidebarPage.js"
);
const { listThreadsWithSources, resetThreadSourcesCache } = await import("../dist/services/codexSessions.js");
const { registerModelDirectory } = await import("../dist/routes/modelDirectory.js");
const { threadAgent } = await import("../dist/services/agentProtocol.js");
const { agySessionHarness } = await import("../dist/services/agyDesktopSessions.js");

function build5kFixture() {
  const baseMs = Date.parse("2026-11-18T12:00:00.000Z");
  const projects = Array.from({ length: 24 }, (_, i) => ({
    id: `proj-${i}`,
    path: `F:/Workspace/Project-${i}`,
    name: `Project ${i}`,
  }));
  const desktopThreads = [];
  const codexIndexed = [];
  const zcodeList = [];
  const claudeList = [];
  const deepseekList = [];
  const storedThreads = [];
  const agyMetaMap = new Map();

  for (let i = 0; i < 5000; i++) {
    const ts = baseMs - i * 15_000;
    const iso = new Date(ts).toISOString();
    const projectPath = projects[i % projects.length].path;
    const mod = i % 5;
    if (mod === 0) {
      const id = `01980000-0000-7000-8000-${String(i).padStart(12, "0")}`;
      desktopThreads.push({
        id,
        title: `Codex Thread ${i}`,
        cwd: projectPath,
        has_user_event: 1,
        created_at_ms: ts - 60_000,
        updated_at_ms: ts,
        recency_at_ms: ts,
      });
      codexIndexed.push({
        id,
        title: `Codex Thread ${i}`,
        projectPath,
        status: i === 0 ? "running" : "idle",
        createdAt: iso,
        updatedAt: iso,
      });
    } else if (mod === 1) {
      const id = `zcode-${i}`;
      zcodeList.push({
        thread: {
          id,
          title: `ZCode Task ${i}`,
          projectPath,
          status: "idle",
          createdAt: iso,
          updatedAt: iso,
        },
      });
    } else if (mod === 2) {
      const id = `claude-desktop-${i}`;
      claudeList.push({
        thread: {
          id,
          title: `Claude Session ${i}`,
          projectPath,
          status: "idle",
          createdAt: iso,
          updatedAt: iso,
        },
      });
    } else if (mod === 3) {
      const id = `deepseek-${i}`;
      deepseekList.push({
        thread: {
          id,
          title: `DeepSeek Task ${i}`,
          projectPath,
          status: "idle",
          createdAt: iso,
          updatedAt: iso,
        },
      });
    } else {
      const id = `antigravity-q0-${i}`;
      storedThreads.push({
        id,
        title: `AGY Thread ${i}`,
        projectPath,
        status: "idle",
        createdAt: iso,
        updatedAt: iso,
      });
      agyMetaMap.set(id, i % 2 === 0 ? { session: `cli-${i}`, transport: "cli" } : { transport: "desktop" });
    }
  }

  return {
    projects,
    desktopSnapshot: {
      pinned: [codexIndexed[0].id, codexIndexed[1].id],
      threads: desktopThreads,
      projects,
      archived: [codexIndexed[10].id],
      threadsLoaded: true,
      pinsAuthoritative: true,
    },
    codexIndexed,
    zcodeList,
    claudeList,
    deepseekList,
    storedThreads,
    agyMetaMap,
  };
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return {
    n: sorted.length,
    p50Ms: Number(pick(0.5).toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    p99Ms: Number(pick(0.99).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function runConcurrentHttp(baseUrl, reqPath, total = 40, concurrency = 5) {
  const samples = [];
  const errors = [];
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) break;
      const t0 = performance.now();
      try {
        const res = await fetch(`${baseUrl}${reqPath}`);
        const text = await res.text();
        if (res.status !== 200) {
          errors.push(`HTTP ${res.status}`);
        } else {
          JSON.parse(text);
          samples.push(performance.now() - t0);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { ...stats(samples), errors: errors.length };
}

const fx = build5kFixture();
const deltaCache = new SidebarDeltaCache();
const goals = new Map([[fx.codexIndexed[0].id, { threadId: fx.codexIndexed[0].id, objective: "Bench Goal", state: "running" }]]);
let slowZcode = false;
let failDeepseek = false;

const stageTimings = { sourceMs: [], mergeAndPageMs: [] };

const app = Fastify();
app.get("/health", async () => ({ ok: true, status: "running" }));
app.get("/api/sidebar", async (request) => {
  const query = sidebarPageQuery.parse(request.query);
  const desktop = fx.desktopSnapshot;
  const allowed = fx.projects;
  const normCache = new Map();
  const normalize = (value) => {
    let hit = normCache.get(value);
    if (hit === undefined) {
      hit = path.resolve(value).toLowerCase();
      normCache.set(value, hit);
    }
    return hit;
  };
  const allowedByNorm = new Map(allowed.map((p) => [normalize(p.path), p]));
  const projects = desktop.projects.map((p) => ({ ...p, ...allowedByNorm.get(normalize(p.path)), name: p.name }));
  if (query.limit !== undefined) {
    const recency = new Map();
    for (const thread of desktop.threads) {
      if (thread.cwd) {
        const key = normalize(thread.cwd);
        const ts = Number(thread.recency_at_ms || thread.updated_at_ms || 0);
        if (ts > (recency.get(key) || 0)) recency.set(key, ts);
      }
    }
    projects.sort((a, b) => (recency.get(normalize(b.path)) || 0) - (recency.get(normalize(a.path)) || 0));
  }
  const page = sidebarPage(projects, query.limit, () => false);
  const result = {
    projects: page.rows,
    allowedProjects: allowed,
    pinned: desktop.pinned,
    hasMore: page.hasMore,
  };
  return query.delta ? deltaCache.reply("projects:" + JSON.stringify({ ...query, since: undefined }), result, ["projects", "allowedProjects"], query.since) : result;
});

app.get("/api/threads", async (request) => {
  const query = sidebarPageQuery.parse(request.query);
  const included = new Set(query.include?.split(",").filter(Boolean) || []);
  const nativeAgents = nativeSidebarAgents(query.agent, included);
  let srcMs = 0;
  const tStart = performance.now();
  const resp = await buildSidebarThreadsResponse(query, {
    listSources: async () => {
      const t0 = performance.now();
      const res = await listThreadsWithSources(fx.storedThreads, false, [], nativeAgents, {
        budgetMs: 40,
        desktop: async () => fx.desktopSnapshot,
        codexIndex: async () => fx.codexIndexed,
        zcode: async () => {
          if (slowZcode) await new Promise((r) => setTimeout(r, 250));
          return fx.zcodeList;
        },
        claude: async () => fx.claudeList,
        deepseek: async () => {
          if (failDeepseek) throw new Error("deepseek db locked");
          return fx.deepseekList;
        },
      });
      srcMs = performance.now() - t0;
      stageTimings.sourceMs.push(srcMs);
      return res;
    },
    cloudList: async () => ({ threads: [], error: "", status: "fresh" }),
    cloudSnapshotsList: async () => [],
    isHidden: () => false,
    sideParent: () => undefined,
    ownsThread: () => false,
    linkedTask: () => undefined,
    readAgentMetaBatch: (ids) => {
      const out = new Map();
      for (const id of ids) {
        if (fx.agyMetaMap.has(id)) out.set(id, fx.agyMetaMap.get(id));
      }
      return out;
    },
    hasAgentHistoryBatch: () => new Set(),
    readStatus: (t) => t.status,
    withReadState: async (rows) => rows.map((t) => ({ ...t })),
    readGoals: () => goals,
    deltaCache,
    agyIsConfirmedDeleted: () => false,
    agyIsUnavailableMirror: () => false,
  });
  stageTimings.mergeAndPageMs.push(Math.max(0, performance.now() - tStart - srcMs));
  return resp;
});

const piModels = [
  { model: "pi::m1", displayName: "Pi M1", supportedReasoningEfforts: [] },
  { model: "pi::m2", displayName: "Pi M2", supportedReasoningEfforts: [] },
];
registerModelDirectory(
  app,
  { request: async () => ({ data: [{ model: "gpt-6.1-sol", displayName: "Sol", supportedReasoningEfforts: [] }] }) },
  {
    models: async () => piModels,
    backends: async () => [{ agent: "pi", installed: true, available: true, reason: "" }],
    pickerCatalog: async () => ({ models: piModels, backends: [{ agent: "pi", installed: true, available: true, reason: "" }], pending: [] }),
  },
  undefined,
  {
    budgetMs: 60,
    piStamp: () => "bench-stamp",
    readPiCatalog: async () => ({ models: piModels, supportsImages: true, supportsPlanMode: false, supportedCommands: [] }),
  },
);

await app.listen({ port: 0, host: "127.0.0.1" });
const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

try {
  // Warm up 1 call before hot benchmark
  await fetch(`${baseUrl}/api/threads?limit=40`).then((r) => r.text());
  await fetch(`${baseUrl}/api/sidebar?limit=20`).then((r) => r.text());
  await fetch(`${baseUrl}/api/models?agents=all&partial=1`).then((r) => r.text());
  stageTimings.sourceMs.length = 0;
  stageTimings.mergeAndPageMs.length = 0;

  const threadsHot = await runConcurrentHttp(baseUrl, "/api/threads?limit=40", 40, 5);
  const threadsStageSource = stats(stageTimings.sourceMs);
  const threadsStageMergePage = stats(stageTimings.mergeAndPageMs);

  const sidebarHot = await runConcurrentHttp(baseUrl, "/api/sidebar?limit=20", 40, 5);
  const modelsHot = await runConcurrentHttp(baseUrl, "/api/models?agents=all&partial=1", 40, 5);
  const healthHot = await runConcurrentHttp(baseUrl, "/health", 40, 5);

  // Degraded slow-source mode: expire source cache, enable slow zcode + failing deepseek
  resetThreadSourcesCache();
  slowZcode = true;
  failDeepseek = true;
  stageTimings.sourceMs.length = 0;
  stageTimings.mergeAndPageMs.length = 0;

  const threadsSlow = await runConcurrentHttp(baseUrl, "/api/threads?limit=40", 40, 5);
  const slowProbeRes = await (await fetch(`${baseUrl}/api/threads?limit=40`)).json();

  console.log(
    JSON.stringify(
      {
        fixtureThreads: 5000,
        concurrency: 5,
        samplesPerRoute: 40,
        hot: {
          threads: threadsHot,
          threadsStages: {
            sourceRead: threadsStageSource,
            mergeFilterPageSerialize: threadsStageMergePage,
            slowestStage:
              threadsStageSource.p95Ms > threadsStageMergePage.p95Ms ? "sourceRead" : "mergeFilterPageSerialize",
          },
          sidebar: sidebarHot,
          models: modelsHot,
          health: healthHot,
        },
        degradedSlowZcodeFailDeepseek: {
          threads: threadsSlow,
          sourceStates: slowProbeRes.sourceStates,
        },
      },
      null,
      2,
    ),
  );

  assert.equal(threadsHot.errors, 0);
  assert.equal(sidebarHot.errors, 0);
  assert.equal(modelsHot.errors, 0);
  assert.equal(healthHot.errors, 0);
  assert.equal(threadsSlow.errors, 0);
  assert.ok(threadsHot.p95Ms <= 150, `Expected /api/threads hot P95 <= 150ms, got ${threadsHot.p95Ms}ms`);
  assert.ok(sidebarHot.p95Ms <= 100, `Expected /api/sidebar hot P95 <= 100ms, got ${sidebarHot.p95Ms}ms`);
  assert.ok(threadsSlow.p95Ms <= 150, `Expected /api/threads slow-source bounded P95 <= 150ms, got ${threadsSlow.p95Ms}ms`);
  assert.equal(slowProbeRes.sourceStates.codex.status, "fresh");
  assert.equal(slowProbeRes.sourceStates.deepseek.status, "unavailable");
  assert.ok(slowProbeRes.threads.length >= 40);
} finally {
  await app.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(home, { recursive: true, force: true });
}
