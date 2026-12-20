// @cmc/session-tools — built from plugins-src/@cmc/session-tools/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/session-tools",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins-src/@cmc/session-tools/src/client.tsx
var client_exports = {};
__export(client_exports, {
  __cmcSessionTools: () => __cmcSessionTools,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);

// host-bus.ts
var HostBus = class {
  interactions;
  sessionTail;
  seq = 0;
  pending = /* @__PURE__ */ new Map();
  panels = /* @__PURE__ */ new Map();
  emit(name, detail) {
    return !window.dispatchEvent(new CustomEvent(name, { detail, cancelable: name === "cmc:open-session" }));
  }
  routePanel = (event) => {
    const handlers = this.panels.get(event.detail?.kind);
    if (handlers) for (const handler of [...handlers]) handler(event);
  };
  onPanel(kinds, handler) {
    if (!this.panels.size) window.addEventListener("cmc:open-panel", this.routePanel);
    for (const kind of kinds) {
      const group = this.panels.get(kind) ?? /* @__PURE__ */ new Set();
      group.add(handler);
      this.panels.set(kind, group);
    }
    return () => {
      for (const kind of kinds) {
        const group = this.panels.get(kind);
        if (group?.delete(handler) && !group.size) this.panels.delete(kind);
      }
      if (!this.panels.size) window.removeEventListener("cmc:open-panel", this.routePanel);
    };
  }
  requestWithAck(name, payload, timeoutMs) {
    const sync = name === "cmc:open-file-preview";
    const key = JSON.stringify([name, payload]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const requestId = "cmc-" + Date.now() + "-" + ++this.seq;
    const ackName = `${name}-ack`;
    let done = false, result = null, timer;
    let complete;
    const promise = sync ? void 0 : new Promise((resolve) => {
      complete = resolve;
    });
    if (promise) this.pending.set(key, promise);
    const finish = (ack) => {
      if (done) return;
      done = true;
      result = ack;
      clearTimeout(timer);
      window.removeEventListener(ackName, onAck);
      this.pending.delete(key);
      complete?.(ack);
    };
    const onAck = ({ detail }) => {
      if (detail?.requestId !== requestId) return;
      if ("sessionId" in payload && detail.sessionId && detail.sessionId !== payload.sessionId) return;
      if ("harness" in payload && payload.harness && detail.harness && detail.harness !== payload.harness) return;
      finish(detail);
    };
    try {
      window.addEventListener(ackName, onAck);
      if (!sync) timer = setTimeout(() => finish(null), timeoutMs);
      window.dispatchEvent(new CustomEvent(name, { detail: { ...payload, requestId } }));
    } catch {
      finish(null);
    }
    if (sync) finish(null);
    return promise ?? result;
  }
};
function hostBus() {
  return window.__cmcHost ??= new HostBus();
}

// plugins-src/@cmc/session-tools/src/client.tsx
var REQUEST_TIMEOUT_MS = 15e3;
var WRITE_TIMEOUT_MS = 35e3;
var RESOLVE_BUDGET_MS = 800;
var LIST_TTL_MS = 3e4;
var STATE_TTL_MS = 15e3;
var OPEN_ACK_TIMEOUT_MS = 6e3;
var AUTO_CONTINUE_PRESETS = [
  { minutes: 30, label: "30 \u5206\u949F" },
  { minutes: 60, label: "1 \u5C0F\u65F6" },
  { minutes: 120, label: "2 \u5C0F\u65F6" },
  { minutes: 240, label: "4 \u5C0F\u65F6" }
];
var str = (value) => typeof value === "string" ? value : "";
function withTimeout(promise, ms) {
  let timer;
  const exceeded = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("\u8BF7\u6C42\u8D85\u65F6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5")), ms);
  });
  return Promise.race([promise, exceeded]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function sessionApi(method, path, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    const pending2 = body === void 0 ? bridge.api(method, path) : bridge.api(method, path, body);
    return withTimeout(Promise.resolve(pending2), timeoutMs);
  }
  const headers = {};
  try {
    const token = window.localStorage?.getItem("cmc.token") || "";
    if (token) headers.Authorization = "Bearer " + token;
  } catch {
  }
  const init = { method, headers, credentials: "same-origin" };
  if (body !== void 0) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const pending = (async () => {
    const response = await window.fetch(path, init);
    let data = null;
    try {
      data = await response.json();
    } catch {
    }
    if (!response.ok) {
      const message = typeof data?.error === "string" ? data.error : data?.error?.message;
      throw new Error(message || `\u8BF7\u6C42\u5931\u8D25\uFF08${response.status}\uFF09`);
    }
    return data;
  })();
  return withTimeout(pending, timeoutMs);
}
function threadPath(threadId, suffix) {
  return `/api/threads/${encodeURIComponent(threadId)}/${suffix}`;
}
function normalizeProjects(payload) {
  const rows = Array.isArray(payload?.projects) ? payload.projects : [];
  return rows.map((row) => ({ id: str(row?.id), name: str(row?.name || row?.path), path: str(row?.path) })).filter((row) => row.path !== "");
}
function normalizeSections(payload) {
  const rows = Array.isArray(payload?.sections) ? payload.sections : [];
  return rows.map((row) => ({ id: str(row?.id), name: str(row?.name || row?.id) })).filter((row) => row.id !== "");
}
function fastLabel(fast) {
  if (fast === true) return "\u5173\u95ED\u5FEB\u6A21\u5F0F";
  if (fast === false) return "\u5F00\u542F\u5FEB\u6A21\u5F0F";
  return "\u5207\u6362\u5FEB\u6A21\u5F0F";
}
function formatUntil(until) {
  const value = typeof until === "number" && Number.isFinite(until) && until > 0 ? until : 0;
  if (!value) return "";
  try {
    return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}
function autoContinueLabel(state) {
  if (!state?.enabled) return "\u81EA\u52A8\u7EED\u8DD1";
  const time = formatUntil(state.until);
  return time ? `\u81EA\u52A8\u7EED\u8DD1\uFF08\u5230 ${time}\uFF09` : "\u81EA\u52A8\u7EED\u8DD1\uFF08\u5DF2\u5F00\u542F\uFF09";
}
function validThreadId(value) {
  return typeof value === "string" && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
}
async function copyText(text) {
  const clipboard = window.navigator?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") throw new Error("\u526A\u8D34\u677F\u4E0D\u53EF\u7528");
  await clipboard.writeText(text);
}
var projectsCache = null;
var sectionsCache = null;
var fastCache = /* @__PURE__ */ new Map();
var autoContinueCache = /* @__PURE__ */ new Map();
var pendingReads = /* @__PURE__ */ new Set();
function trackRead(promise) {
  pendingReads.add(promise);
  void promise.then(() => {
    pendingReads.delete(promise);
  }, () => {
    pendingReads.delete(promise);
  });
}
function refreshProjects() {
  if (projectsCache && Date.now() - projectsCache.at < LIST_TTL_MS) return;
  trackRead(sessionApi("GET", "/api/projects").then((payload) => {
    projectsCache = { at: Date.now(), rows: normalizeProjects(payload) };
  }).catch(() => {
  }));
}
function refreshSections() {
  if (sectionsCache && Date.now() - sectionsCache.at < LIST_TTL_MS) return;
  trackRead(sessionApi("GET", "/api/thread-sections").then((payload) => {
    sectionsCache = { at: Date.now(), rows: normalizeSections(payload) };
  }).catch(() => {
  }));
}
function refreshThreadState(threadId) {
  const fast = fastCache.get(threadId);
  if (!fast || Date.now() - fast.at >= STATE_TTL_MS) {
    trackRead(sessionApi("GET", threadPath(threadId, "fast")).then((payload) => {
      if (typeof payload?.fast === "boolean" || payload?.fast === null) {
        fastCache.set(threadId, { at: Date.now(), fast: typeof payload?.fast === "boolean" ? payload.fast : null });
      }
    }).catch(() => {
    }));
  }
  const auto = autoContinueCache.get(threadId);
  if (!auto || Date.now() - auto.at >= STATE_TTL_MS) {
    trackRead(sessionApi("GET", threadPath(threadId, "auto-continue")).then((payload) => {
      if (typeof payload?.enabled === "boolean") {
        autoContinueCache.set(threadId, { at: Date.now(), state: { enabled: payload.enabled, until: typeof payload?.until === "number" ? payload.until : 0 } });
      }
    }).catch(() => {
    }));
  }
}
function cachedFast(threadId) {
  const entry = fastCache.get(threadId);
  return entry && Date.now() - entry.at < STATE_TTL_MS ? entry.fast : null;
}
function cachedAutoContinue(threadId) {
  const entry = autoContinueCache.get(threadId);
  return entry && Date.now() - entry.at < STATE_TTL_MS ? entry.state : null;
}
async function readFast(threadId, timeoutMs = REQUEST_TIMEOUT_MS) {
  const payload = await sessionApi("GET", threadPath(threadId, "fast"), void 0, timeoutMs);
  if (typeof payload?.fast !== "boolean") throw new Error("\u5FEB\u6A21\u5F0F\u72B6\u6001\u672A\u77E5\uFF0C\u65E0\u6CD5\u5207\u6362");
  fastCache.set(threadId, { at: Date.now(), fast: payload.fast });
  return payload.fast;
}
function apply(ctx) {
  const menus = ctx.contextMenus;
  if (!menus || typeof menus.register !== "function") {
    console.warn("[cmc/session-tools] contextMenus \u4E0D\u53EF\u7528\uFF0C\u8DF3\u8FC7\u83DC\u5355\u6CE8\u518C");
    return;
  }
  const notify = (text, success = false) => {
    try {
      menus.notify?.(text, success);
    } catch {
    }
  };
  const moveToProject = async (threadId, project) => {
    await sessionApi("POST", threadPath(threadId, "move"), { projectPath: project.path }, WRITE_TIMEOUT_MS);
    projectsCache = { at: Date.now(), rows: projectsCache?.rows ?? [] };
    notify(`\u5DF2\u79FB\u52A8\u5230\u9879\u76EE\u300C${project.name}\u300D`, true);
  };
  const moveToSection = async (threadId, section) => {
    await sessionApi("POST", threadPath(threadId, "move"), { sectionId: section ? section.id : null }, WRITE_TIMEOUT_MS);
    notify(section ? `\u5DF2\u79FB\u52A8\u5230\u5206\u533A\u300C${section.name}\u300D` : "\u5DF2\u79FB\u56DE\u9ED8\u8BA4\u5206\u533A", true);
  };
  const toggleFast = async (threadId) => {
    const known = cachedFast(threadId);
    const current = known !== null ? known : await readFast(threadId, WRITE_TIMEOUT_MS);
    const targetFast = !current;
    const payload = await sessionApi("PUT", threadPath(threadId, "fast"), { fast: targetFast }, WRITE_TIMEOUT_MS);
    if (payload?.fast !== targetFast) throw new Error("\u5FEB\u6A21\u5F0F\u672A\u786E\u8BA4\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u83DC\u5355\u67E5\u770B");
    fastCache.set(threadId, { at: Date.now(), fast: targetFast });
    notify(`\u5FEB\u6A21\u5F0F\u5DF2${targetFast ? "\u5F00\u542F" : "\u5173\u95ED"}`, true);
  };
  const setAutoContinue = async (threadId, enabled, minutes) => {
    const body = enabled && minutes !== void 0 ? { enabled: true, minutes } : { enabled };
    const payload = await sessionApi("POST", threadPath(threadId, "auto-continue"), body, WRITE_TIMEOUT_MS);
    if (typeof payload?.enabled !== "boolean" || payload.enabled !== enabled) throw new Error("\u81EA\u52A8\u7EED\u8DD1\u72B6\u6001\u672A\u786E\u8BA4\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u83DC\u5355\u67E5\u770B");
    const state = { enabled, until: typeof payload?.until === "number" ? payload.until : 0 };
    autoContinueCache.set(threadId, { at: Date.now(), state });
    if (!enabled) {
      notify("\u81EA\u52A8\u7EED\u8DD1\u5DF2\u5173\u95ED", true);
    } else {
      const time = formatUntil(state.until);
      notify(time ? `\u81EA\u52A8\u7EED\u8DD1\u5DF2\u5F00\u542F\uFF0C\u5230 ${time}` : "\u81EA\u52A8\u7EED\u8DD1\u5DF2\u5F00\u542F", true);
    }
  };
  const openSideChat = async (threadId) => {
    const payload = await sessionApi("POST", threadPath(threadId, "side"), {}, WRITE_TIMEOUT_MS);
    const sideId = str(payload?.thread?.id);
    if (!validThreadId(sideId)) throw new Error("\u4FA7\u804A\u5DF2\u521B\u5EFA\uFF0C\u4F46\u672A\u8FD4\u56DE\u4F1A\u8BDD\u6807\u8BC6");
    const ack = await hostBus().requestWithAck("cmc:open-session", { sessionId: sideId }, OPEN_ACK_TIMEOUT_MS);
    if (ack && ack.ok === true) {
      notify("\u4FA7\u804A\u5DF2\u6253\u5F00", true);
    } else {
      notify("\u4FA7\u804A\u5DF2\u521B\u5EFA\uFF0C\u4F46\u6253\u5F00\u672A\u786E\u8BA4\uFF1B\u8BF7\u7A0D\u540E\u5728\u4F1A\u8BDD\u5217\u8868\u4E2D\u67E5\u627E", false);
    }
  };
  const resolveSession = async (value, signal) => {
    const threadId = value?.sessionId;
    if (!validThreadId(threadId)) return [];
    refreshProjects();
    refreshSections();
    refreshThreadState(threadId);
    if (pendingReads.size) {
      let timer;
      const budget = new Promise((resolve) => {
        timer = setTimeout(resolve, RESOLVE_BUDGET_MS);
      });
      await Promise.race([Promise.allSettled([...pendingReads]), budget]);
      clearTimeout(timer);
    }
    if (signal?.aborted) return [];
    const projectChildren = !projectsCache ? [{ id: "projects-unavailable", label: "\u9879\u76EE\u5217\u8868\u8BFB\u53D6\u4E2D\uFF0C\u91CD\u65B0\u6253\u5F00\u83DC\u5355\u91CD\u8BD5", disabled: true }] : projectsCache.rows.length ? projectsCache.rows.map((project, index) => ({
      id: `project-${index}`,
      label: project.name,
      failureLabel: `\u79FB\u52A8\u5230\u9879\u76EE\u300C${project.name}\u300D\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5`,
      run: () => moveToProject(threadId, project)
    })) : [{ id: "projects-empty", label: "\u6682\u65E0\u9879\u76EE\uFF0C\u8BF7\u5148\u5728\u4FA7\u680F\u6DFB\u52A0\u9879\u76EE", disabled: true }];
    const sectionChildren = !sectionsCache ? [{ id: "sections-unavailable", label: "\u5206\u533A\u5217\u8868\u8BFB\u53D6\u4E2D\uFF0C\u91CD\u65B0\u6253\u5F00\u83DC\u5355\u91CD\u8BD5", disabled: true }] : [
      {
        id: "section-default",
        label: "\u9ED8\u8BA4\u5206\u533A",
        failureLabel: "\u79FB\u52A8\u5230\u9ED8\u8BA4\u5206\u533A\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5",
        run: () => moveToSection(threadId, null)
      },
      ...sectionsCache.rows.map((section, index) => ({
        id: `section-${index}`,
        label: section.name,
        failureLabel: `\u79FB\u52A8\u5230\u5206\u533A\u300C${section.name}\u300D\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5`,
        run: () => moveToSection(threadId, section)
      }))
    ];
    const autoState = cachedAutoContinue(threadId);
    const autoChildren = [
      ...autoState?.enabled ? [{
        id: "auto-continue-off",
        label: "\u5173\u95ED\u81EA\u52A8\u7EED\u8DD1",
        failureLabel: "\u5173\u95ED\u81EA\u52A8\u7EED\u8DD1\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5",
        run: () => setAutoContinue(threadId, false)
      }] : [],
      ...AUTO_CONTINUE_PRESETS.map((preset) => ({
        id: `auto-continue-${preset.minutes}`,
        label: preset.label,
        failureLabel: "\u5F00\u542F\u81EA\u52A8\u7EED\u8DD1\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5",
        run: () => setAutoContinue(threadId, true, preset.minutes)
      }))
    ];
    return [
      {
        id: "move-project",
        label: "\u79FB\u52A8\u5230\u9879\u76EE",
        separatorBefore: true,
        children: projectChildren
      },
      {
        id: "move-section",
        label: "\u79FB\u52A8\u5230\u5206\u533A",
        children: sectionChildren
      },
      {
        id: "fast-toggle",
        label: fastLabel(cachedFast(threadId)),
        failureLabel: "\u5207\u6362\u5FEB\u6A21\u5F0F\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5",
        run: () => toggleFast(threadId)
      },
      {
        id: "auto-continue",
        label: autoContinueLabel(autoState),
        children: autoChildren
      },
      {
        id: "side-chat",
        label: "\u53D1\u8D77\u4FA7\u804A",
        failureLabel: "\u53D1\u8D77\u4FA7\u804A\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5",
        run: () => openSideChat(threadId)
      }
    ];
  };
  const resolveWorkspace = (value) => {
    const path = str(value?.path);
    if (!path || path.length > 4096) return [];
    return [{
      id: "copy-path",
      label: "\u590D\u5236\u5DE5\u4F5C\u533A\u8DEF\u5F84",
      failureLabel: "\u590D\u5236\u8DEF\u5F84\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u526A\u8D34\u677F\u6743\u9650",
      run: async () => {
        await copyText(path);
        notify("\u5DE5\u4F5C\u533A\u8DEF\u5F84\u5DF2\u590D\u5236", true);
      }
    }];
  };
  const registerSession = () => menus.register({
    id: "cmc.sessionTools.session",
    target: "session",
    order: 300,
    resolve: resolveSession
  });
  const registerWorkspace = () => menus.register({
    id: "cmc.sessionTools.workspace",
    target: "workspace",
    order: 300,
    resolve: resolveWorkspace
  });
  if (typeof ctx.effect === "function") {
    ctx.effect(registerSession, "@cmc/session-tools: session menu");
    ctx.effect(registerWorkspace, "@cmc/session-tools: workspace menu");
  } else {
    registerSession();
    registerWorkspace();
  }
}
var inject = ["contextMenus"];
var __cmcSessionTools = {
  sessionApi,
  threadPath,
  normalizeProjects,
  normalizeSections,
  fastLabel,
  autoContinueLabel,
  formatUntil,
  validThreadId,
  copyText,
  AUTO_CONTINUE_PRESETS,
  RESOLVE_BUDGET_MS,
  LIST_TTL_MS,
  STATE_TTL_MS
};

		return module.exports;
	}
});
