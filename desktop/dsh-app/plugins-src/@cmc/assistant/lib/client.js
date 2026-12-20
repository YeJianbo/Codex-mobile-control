// @cmc/assistant — built from plugins-src/@cmc/assistant/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/assistant",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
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
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins-src/@cmc/assistant/src/client.tsx
var client_exports = {};
__export(client_exports, {
  AssistantPanel: () => AssistantPanel,
  AssistantRightBody: () => AssistantRightBody,
  AssistantTrigger: () => AssistantTrigger,
  __cmcAssistant: () => __cmcAssistant,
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

// plugins-src/@cmc/assistant/src/client.tsx
var React = __toESM(require("react"), 1);
var import_jsx_runtime = require("react/jsx-runtime");
var REQUEST_TIMEOUT_MS = 7e4;
var WORKFLOW_TIMEOUT_MS = 15e3;
var str = (v) => typeof v === "string" ? v : "";
var ASSISTANT_TAB_ID = "@cmc/assistant/right";
var ASSISTANT_TAB_KIND = "cmcAssistant";
var ASSISTANT_TAB_TITLE = "Bot";
var ASSISTANT_OPEN_RIGHT_EVENT = "cmc-assistant:open-right";
var preservedView = "run";
var preservedDraft = "";
var preservedFollowup = "";
var preservedSelectedId = "";
var preservedScrollTop = 0;
var BOT_NAME_STORAGE_KEY = "cmc.dsh.bot-display-names";
var BOT_DISPLAY_NAME_DEFAULTS = {
  codex: "\u5F90\u4FCA\u5E73",
  claude: "Claude Code",
  antigravity: "Antigravity Cli",
  "agy-desktop": "Antigravity",
  grok: "Grok Build",
  deepseek: "DeepSeek Harness",
  hermes: "Hermes",
  opencode: "OpenCode",
  zcode: "ZCode",
  pi: "Pi",
  commandcode: "Command Code",
  acp: "\u81EA\u5B9A\u4E49 ACP"
};
var preservedHarnessId = "";
var preservedBotNames = null;
function normalizeBotDisplayNames(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    const id = str(key).trim();
    const name = str(value).trim().slice(0, 64);
    if (id && id.length <= 64 && name) out[id] = name;
  }
  return out;
}
function defaultBotDisplayName(harnessId, catalogLabel) {
  const id = str(harnessId).trim();
  if (!id) return "";
  if (id === "codex") return "\u5F90\u4FCA\u5E73";
  const label = str(catalogLabel).trim();
  if (label) return label;
  return BOT_DISPLAY_NAME_DEFAULTS[id] || id;
}
function resolveBotDisplayName(harnessId, names, catalogLabel) {
  const id = str(harnessId).trim();
  if (!id) return "";
  const custom = str(names?.[id]).trim();
  if (custom) return custom.slice(0, 64);
  return defaultBotDisplayName(id, catalogLabel);
}
function deleteBotDisplayName(harnessId, names) {
  const next = normalizeBotDisplayNames(names || {});
  delete next[str(harnessId).trim()];
  return next;
}
function readBotDisplayNames(storage) {
  try {
    const raw = (storage ?? window.localStorage)?.getItem?.(BOT_NAME_STORAGE_KEY);
    return normalizeBotDisplayNames(raw);
  } catch {
    return {};
  }
}
function writeBotDisplayNames(names, storage) {
  const normalized = normalizeBotDisplayNames(names);
  preservedBotNames = normalized;
  try {
    (storage ?? window.localStorage)?.setItem?.(BOT_NAME_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
  }
  return normalized;
}
function persistBotDisplayNames(names) {
  return writeBotDisplayNames(names);
}
function catalogLabelForHarness(id) {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem("cmc.dsh.harness.catalog") || "null");
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const found = items.find((item) => str(item?.id) === id);
    return str(found?.label).trim();
  } catch {
    return "";
  }
}
function currentHarnessInfo() {
  let id = "";
  let label = "";
  try {
    const parsed = JSON.parse(window.localStorage?.getItem("cmc.dsh.harness.catalog") || "null");
    id = str(parsed?.current).trim();
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    label = str(items.find((item) => str(item?.id) === id)?.label).trim();
  } catch {
  }
  if (!id) {
    try {
      id = str(window.localStorage?.getItem("cmc.dsh.harness")).trim();
    } catch {
    }
  }
  if (id && !label) label = catalogLabelForHarness(id) || BOT_DISPLAY_NAME_DEFAULTS[id] || "";
  if (id) preservedHarnessId = id;
  return { id, label };
}
function harnessIdFromDetail(detail) {
  const d = detail && typeof detail === "object" ? detail : null;
  return str(d?.current).trim() || str(d?.harness).trim();
}
function harnessInfoFromDetail(detail) {
  const id = harnessIdFromDetail(detail);
  const fresh = currentHarnessInfo();
  if (!id) return fresh;
  preservedHarnessId = id;
  if (fresh.id === id) return fresh;
  return { id, label: catalogLabelForHarness(id) || BOT_DISPLAY_NAME_DEFAULTS[id] || "" };
}
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u7EDF\u7B79\u6682\u65F6\u4E0D\u53EF\u7528\uFF1B\u5355\u804A\u4E0D\u53D7\u5F71\u54CD";
  }
  return message ? message.slice(0, 200) : "\u8BF7\u6C42\u5931\u8D25";
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("\u8BF7\u6C42\u8D85\u65F6\uFF0C\u7ED3\u679C\u5F85\u786E\u8BA4\uFF0C\u8BF7\u5237\u65B0\u4EFB\u52A1\u67E5\u770B\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function assistantApi(method, path, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const full = "/api/console-management/" + path;
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    const pending = body === void 0 ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, timeoutMs);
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
  const response = await window.fetch(full, init);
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
}
async function assistantGet(path) {
  return assistantApi("GET", path);
}
function workflowErrorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/结果待确认/.test(message)) {
    return "\u7ED3\u679C\u5F85\u786E\u8BA4\uFF1B\u91CD\u8BD5\u4E0D\u4F1A\u65B0\u5EFA\u7B2C\u4E8C\u4E2A\u8FD0\u884C";
  }
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u5DE5\u4F5C\u6D41\u6682\u65F6\u4E0D\u53EF\u7528\uFF1BDot \u5BF9\u8BDD\u4E0D\u53D7\u5F71\u54CD";
  }
  return message ? message.slice(0, 200) : "\u8BF7\u6C42\u5931\u8D25";
}
function newWorkflowStartRequestId() {
  let suffix = "";
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) suffix = uuid;
  } catch {
  }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return ("wf-start-" + Date.now().toString(36) + "-" + suffix).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}
function newRequestId() {
  let suffix = "";
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) suffix = uuid;
  } catch {
  }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `dot-${Date.now().toString(36)}-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100);
}
function normalizeTasks(payload) {
  const rows = Array.isArray(payload?.tasks) ? payload.tasks : [];
  return rows.map((row) => ({
    id: str(row?.id),
    title: str(row?.title || row?.text),
    text: str(row?.text || ""),
    mode: str(row?.mode || ""),
    state: str(row?.state || ""),
    model: str(row?.model || ""),
    harness: str(row?.harness || ""),
    createdAt: str(row?.createdAt || ""),
    error: str(row?.error || "")
  })).filter((row) => row.id);
}
function normalizeDetail(payload) {
  const rawTask = payload?.task && typeof payload.task === "object" ? payload.task : null;
  const task = rawTask ? normalizeTasks({ tasks: [rawTask] })[0] || null : null;
  const events = Array.isArray(payload?.history?.events) ? payload.history.events : [];
  const messages = events.map((event) => ({
    role: event?.type === "user.message" ? "user" : "assistant",
    text: str(event?.text || event?.detail || "")
  })).filter((m) => m.text);
  const approvals = (Array.isArray(payload?.approvals) ? payload.approvals : []).map((a) => ({
    id: str(a?.id),
    title: str(a?.title || a?.toolName || "\u5F85\u786E\u8BA4\u64CD\u4F5C"),
    detail: str(a?.detail || a?.reason || "")
  })).filter((a) => a.id);
  return { task, messages, approvals, receiptMissing: payload?.receiptMissing === true };
}
function normalizeWorkflows(payload) {
  const rows = Array.isArray(payload?.workflows) ? payload.workflows : [];
  return rows.filter((row) => row && typeof row.id === "string" && row.id).map((row) => ({
    id: row.id,
    title: str(row.title) || "\u5DE5\u4F5C\u6D41",
    projectPath: str(row.projectPath)
  }));
}
function workflowStartBody(workflow, requestId) {
  return { workflowId: workflow.id, requestId, expectedProjectPath: str(workflow.projectPath) };
}
function normalizeStartReceipt(payload) {
  if (!payload || typeof payload !== "object") return null;
  const id = str(payload.id || payload.runId);
  if (!id) return null;
  return {
    id,
    workflowId: str(payload.workflowId),
    status: str(payload.status),
    title: str(payload.goal || payload.title),
    projectPath: str(payload.projectPath)
  };
}
async function requestWorkflowStart(workflow, requestId) {
  const payload = await assistantApi("POST", "workflow-studio/runs/start", workflowStartBody(workflow, requestId), WORKFLOW_TIMEOUT_MS);
  return normalizeStartReceipt(payload);
}
var RUN_STATUS_LABELS = {
  running: "\u6267\u884C\u4E2D",
  waiting_approval: "\u7B49\u5F85\u786E\u8BA4",
  failed: "\u5931\u8D25",
  stopped: "\u5DF2\u505C\u6B62",
  uncertain: "\u5F85\u786E\u8BA4",
  completed: "\u5DF2\u5B8C\u6210",
  settled: "\u5DF2\u5B8C\u6210",
  pending: "\u5F85\u6267\u884C",
  skipped: "\u672A\u6267\u884C",
  idle: "\u5F85\u547D",
  starting: "\u542F\u52A8\u4E2D",
  error: "\u6267\u884C\u5931\u8D25"
};
function runStatusLabel(status) {
  return RUN_STATUS_LABELS[status] || status || "\u72B6\u6001\u672A\u77E5";
}
function normalizeOrchestrationStep(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nodeId = str(raw.nodeId);
  if (!nodeId) return null;
  return { nodeId, ordinal: Number(raw.ordinal) || 0, title: str(raw.title) || nodeId, status: str(raw.status), kind: str(raw.kind) };
}
function orchestrationTier(run) {
  if (run.continuation.action === "retry") return 0;
  if (run.blocker?.kind === "approval" || run.status === "waiting_approval") return 1;
  if (run.active || run.status === "running") return 2;
  return 3;
}
function normalizeOrchestration(payload) {
  const rows = Array.isArray(payload?.runs) ? payload.runs : [];
  const runs = rows.map((row) => {
    const continuation = row?.continuation && typeof row.continuation === "object" ? row.continuation : {};
    const progress = row?.progress && typeof row.progress === "object" ? row.progress : {};
    const run = {
      runId: str(row?.runId),
      workflowId: str(row?.workflowId),
      title: str(row?.title) || "\u5DE5\u4F5C\u6D41",
      projectPath: str(row?.projectPath),
      status: str(row?.status),
      active: row?.active === true,
      updatedAt: str(row?.updatedAt),
      progress: { done: Number(progress.done) || 0, total: Number(progress.total) || 0 },
      blocker: normalizeOrchestrationStep(row?.blocker),
      next: normalizeOrchestrationStep(row?.next),
      continuation: {
        action: str(continuation.action) || "none",
        nodeId: str(continuation.nodeId),
        reason: str(continuation.reason),
        keepsRequestId: continuation.keepsRequestId === true
      }
    };
    return run;
  }).filter((run) => run.runId);
  return runs.sort((a, b) => orchestrationTier(a) - orchestrationTier(b) || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}
function workflowContinueBody(run, requestId) {
  return { runId: run.runId, nodeId: run.continuation.nodeId, requestId };
}
async function requestWorkflowContinue(run, requestId) {
  return assistantApi("POST", "workflow-studio/runs/continue", workflowContinueBody(run, requestId), WORKFLOW_TIMEOUT_MS);
}
function openWorkflows(target) {
  const runId = str(target?.runId);
  const detail = { kind: "workflows" };
  if (runId) {
    detail.runId = runId;
    const workflowId = str(target?.workflowId);
    if (workflowId) detail.workflowId = workflowId;
  }
  try {
    hostBus().emit("cmc:open-panel", detail);
  } catch {
  }
}
function openAutomations() {
  try {
    hostBus().emit("cmc:open-panel", { kind: "workflows", tab: "automations" });
  } catch {
  }
}
function openHuddle(target) {
  const runId = str(target?.runId);
  try {
    if (runId) {
      const workflowId = str(target?.workflowId);
      const detail = { groupId: "workflow:" + runId, runId };
      if (workflowId) detail.workflowId = workflowId;
      window.dispatchEvent(new CustomEvent("cmc-huddle:open", { detail }));
    } else {
      window.dispatchEvent(new CustomEvent("cmc-huddle:open"));
    }
  } catch {
  }
}
function assistantTabDefinition() {
  return { id: ASSISTANT_TAB_ID, kind: ASSISTANT_TAB_KIND, priority: "extension", title: () => ASSISTANT_TAB_TITLE };
}
function openAssistantRightTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    ctx.sidebarRight.openTab(ASSISTANT_TAB_KIND);
    return true;
  } catch (error) {
    console.error("[cmc-assistant] \u6253\u5F00\u53F3\u4FA7 Bot \u9875\u7B7E\u5931\u8D25\uFF1A", error);
    return false;
  }
}
function openAssistantRightPanel() {
  try {
    window.dispatchEvent(new CustomEvent(ASSISTANT_OPEN_RIGHT_EVENT));
  } catch {
  }
}
function runStatusDotColor(status) {
  const s = str(status);
  if (["running", "starting", "accepted", "submitted", "queued"].includes(s)) return "#0969da";
  if (["waiting_approval", "pending", "uncertain", "blocked"].includes(s)) return "#bf8700";
  if (["failed", "error", "errored"].includes(s)) return "#d1242f";
  if (["completed", "settled", "succeeded", "done"].includes(s)) return "#1a7f37";
  return "#6e7781";
}
function StatusDot(props) {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "span",
    {
      "aria-hidden": "true",
      style: {
        display: "inline-block",
        width: "7px",
        height: "7px",
        borderRadius: "50%",
        flex: "none",
        background: runStatusDotColor(props.status),
        marginRight: "5px",
        verticalAlign: "middle"
      }
    }
  );
}
function RunStatePill(props) {
  const state = str(props.status) || "unknown";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "span",
    {
      className: "cmc-assistant-state",
      "data-state": state,
      title: `\u72B6\u6001\uFF1A${props.label}`,
      "aria-label": `\u72B6\u6001\uFF1A${props.label}`,
      children: props.label
    }
  );
}
function AssistantRefreshIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" })
  ] });
}
var ASSISTANT_PANEL_CSS = `
.cmc-assistant-right { container-type: inline-size; container-name: cmc-assistant-right; scrollbar-gutter: stable; }
.cmc-assistant-right button, .cmc-assistant-right textarea, .cmc-assistant-right input, .cmc-assistant-right select { min-height: 24px; }
.cmc-assistant-right button:disabled { opacity: .55; cursor: not-allowed; }
.cmc-assistant-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-assistant-right [hidden] { display: none !important; }
.cmc-assistant-icon-btn { display: inline-flex !important; align-items: center; justify-content: center; width: 28px !important; height: 28px !important; padding: 4px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)) !important; border-radius: 6px !important; background: transparent !important; box-shadow: none !important; color: inherit; flex: none; cursor: pointer; box-sizing: border-box; }
/* ---- \u6807\u7B7E\u5BFC\u822A\uFF08\u534F\u4F5C\u53F0 .cmc-huddle-tabs \u540C\u89C4\u683C\uFF09 ---- */
.cmc-assistant-viewtabs { display: flex; flex-wrap: nowrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: thin; flex: none; min-width: 0; }
.cmc-assistant-viewtabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-assistant-viewtabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-assistant-viewtabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb) !important; font-weight: 600; }
.cmc-assistant-viewtabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-assistant-viewtabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
.cmc-assistant-console { overflow-wrap: anywhere; }
.cmc-assistant-scroll { scrollbar-gutter: stable; overscroll-behavior: contain; }
/* ---- \u5DE5\u4F5C\u884C\uFF08\u534F\u4F5C\u53F0 .cmc-huddle-work-card \u540C\u89C4\u683C\uFF1A\u9762\u677F\u5E95\u3001\u6781\u7EC6\u8FB9\u300112px \u5706\u89D2\u3001\u5168\u5BBD\u957F\u884C\u4E0D\u6324\u538B\uFF09 ---- */
.cmc-assistant-task { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; margin: 0 0 8px; box-sizing: border-box; min-width: 0; }
.cmc-assistant-task:last-child { margin-bottom: 0; }
.cmc-assistant-task-main { min-width: 0; }
.cmc-assistant-task-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-assistant-task-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); }
.cmc-assistant-task-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-assistant-task-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-assistant-task-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.cmc-assistant-task-actions button { white-space: nowrap; }
.cmc-assistant-task-row { cursor: pointer; }
.cmc-assistant-task-row[aria-pressed="true"] { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)) !important; }
.cmc-assistant-message { display: grid; gap: 2px; padding: 8px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25)); min-width: 0; }
.cmc-assistant-message-body { font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
/* ---- \u72B6\u6001\u5FBD\u7AE0\uFF08\u534F\u4F5C\u53F0 .cmc-huddle-state \u540C\u89C4\u683C\uFF1A\u989C\u8272 + \u5F62\u72B6\u53CC\u91CD\u7F16\u7801\uFF09 ---- */
.cmc-assistant-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-assistant-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-assistant-state[data-state="running"]::before, .cmc-assistant-state[data-state="starting"]::before, .cmc-assistant-state[data-state="queued"]::before, .cmc-assistant-state[data-state="pending"]::before, .cmc-assistant-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-assistant-state[data-state="running"], .cmc-assistant-state[data-state="completed"], .cmc-assistant-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-assistant-state[data-state="completed"]::before, .cmc-assistant-state[data-state="settled"]::before { content: "\u2713"; }
.cmc-assistant-state[data-state="waiting_approval"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-assistant-state[data-state="waiting_approval"]::before { content: "!"; }
.cmc-assistant-state[data-state="failed"], .cmc-assistant-state[data-state="error"], .cmc-assistant-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-assistant-state[data-state="failed"]::before, .cmc-assistant-state[data-state="error"]::before, .cmc-assistant-state[data-state="timeout"]::before { content: "\xD7"; }
.cmc-assistant-state[data-state="interrupted"]::before, .cmc-assistant-state[data-state="cancelled"]::before, .cmc-assistant-state[data-state="canceled"]::before { content: "\u25A0"; }
.cmc-assistant-split { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.cmc-assistant-md-detail { display: none; }
.cmc-assistant-console[data-cmc-assistant-detail-open="true"] .cmc-assistant-md-list { display: none; }
.cmc-assistant-console[data-cmc-assistant-detail-open="true"] .cmc-assistant-md-detail { display: block; }
@container cmc-assistant-right (max-width: 480px) {
  .cmc-assistant-head-name { max-width: 96px; }
  .cmc-assistant-viewtabs { gap: 14px; }
  .cmc-assistant-task { padding: 10px 12px; }
  .cmc-assistant-composer { flex-wrap: wrap; }
  .cmc-assistant-composer textarea { flex: 1 1 100% !important; }
  .cmc-assistant-composer button { margin-inline-start: auto; }
}
@container cmc-assistant-right (min-width: 720px) {
  .cmc-assistant-split { flex-direction: row; }
  .cmc-assistant-md-list { flex: 0 0 320px !important; border-right: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); display: block !important; }
  .cmc-assistant-md-detail { display: block !important; min-width: 0; }
  .cmc-assistant-detail-back { display: none !important; }
}
@media (pointer: coarse) {
  .cmc-assistant-viewtabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
@media (forced-colors: active) {
  .cmc-assistant-task, .cmc-assistant-state { border: 1px solid CanvasText; }
  .cmc-assistant-viewtabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-assistant-viewtabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-assistant-right :focus-visible { outline-color: Highlight; }
}
`;
var styles = {
  trigger: {
    fontSize: "12px",
    padding: "2px 6px",
    minHeight: "24px",
    borderRadius: "6px",
    border: "1px solid transparent",
    background: "transparent",
    cursor: "pointer",
    color: "inherit",
    display: "flex",
    width: "100%",
    boxSizing: "border-box",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "4px",
    textAlign: "left",
    whiteSpace: "nowrap"
  },
  rightShell: {
    width: "100%",
    height: "100%",
    minWidth: 0,
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    fontSize: "13px",
    lineHeight: "20px",
    color: "inherit"
  },
  shell: {
    display: "flex",
    flexDirection: "column",
    flex: "1",
    minHeight: 0,
    height: "100%",
    fontSize: "13px",
    lineHeight: "20px"
  },
  topBar: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "8px 16px",
    flexWrap: "nowrap",
    overflow: "hidden",
    minWidth: 0,
    boxSizing: "border-box",
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    flex: "none"
  },
  headTitle: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
  headName: {
    color: "var(--dsw-alias-label-tertiary, inherit)",
    fontSize: "12px",
    lineHeight: "18px",
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flex: "none"
  },
  iconButton: {
    fontSize: "12px",
    padding: "4px",
    borderRadius: "6px",
    cursor: "pointer",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    flex: "none",
    lineHeight: "18px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "28px",
    height: "28px",
    boxSizing: "border-box"
  },
  nameInput: {
    fontSize: "13px",
    padding: "4px 8px",
    minHeight: "28px",
    borderRadius: "6px",
    width: "140px",
    maxWidth: "40vw",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    background: "transparent",
    color: "inherit",
    boxSizing: "border-box",
    minWidth: 0
  },
  viewTabs: {
    display: "flex",
    gap: "20px",
    padding: "0 16px",
    flexWrap: "nowrap",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    flex: "none",
    minWidth: 0
  },
  viewTab: {
    fontSize: "13px",
    padding: "8px 2px 10px",
    borderRadius: "0",
    cursor: "pointer",
    border: "0",
    background: "transparent",
    color: "var(--dsw-alias-label-tertiary, inherit)",
    whiteSpace: "nowrap",
    lineHeight: "1.2",
    position: "relative",
    flex: "0 0 auto",
    margin: 0
  },
  main: { display: "flex", flexDirection: "column", flex: "1", minHeight: 0 },
  scroll: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: "8px 16px",
    boxSizing: "border-box",
    minWidth: 0
  },
  listPane: {
    flex: "0 0 auto",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: "8px 16px",
    boxSizing: "border-box",
    minWidth: 0
  },
  detailPane: {
    flex: "1 1 auto",
    minHeight: 0,
    minWidth: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: "8px 16px 16px",
    boxSizing: "border-box"
  },
  detailSection: {
    borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))",
    paddingTop: "8px",
    marginTop: "8px"
  },
  row: {
    display: "block",
    width: "100%",
    textAlign: "left",
    cursor: "pointer",
    background: "transparent",
    border: "0",
    borderRadius: "6px",
    padding: "8px",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    boxSizing: "border-box",
    overflowWrap: "anywhere"
  },
  rowSelected: { background: "color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))" },
  listRow: {
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))",
    padding: "8px 0",
    minWidth: 0,
    overflowWrap: "anywhere"
  },
  meta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "18px", overflowWrap: "anywhere" },
  smallButton: {
    fontSize: "12px",
    padding: "4px 8px",
    borderRadius: "6px",
    cursor: "pointer",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    flex: "none",
    lineHeight: "18px"
  },
  sendButton: {
    fontSize: "12px",
    padding: "4px 12px",
    borderRadius: "6px",
    cursor: "pointer",
    border: "1px solid var(--dsw-alias-state-info-primary, #2563eb)",
    fontWeight: 600,
    flex: "none",
    lineHeight: "18px",
    background: "var(--dsw-alias-state-info-primary, #2563eb)",
    color: "#fff"
  },
  composer: {
    display: "flex",
    gap: "8px",
    alignItems: "flex-end",
    padding: "8px 16px",
    flex: "none",
    borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))"
  },
  textarea: {
    flex: "1 1 auto",
    minWidth: 0,
    minHeight: "48px",
    fontSize: "13px",
    lineHeight: "20px",
    padding: "8px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    background: "transparent",
    color: "inherit",
    boxSizing: "border-box",
    resize: "vertical"
  },
  detailTextarea: {
    flex: "1 1 auto",
    minWidth: 0,
    width: "100%",
    minHeight: "48px",
    fontSize: "13px",
    lineHeight: "20px",
    padding: "8px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    background: "transparent",
    color: "inherit",
    boxSizing: "border-box",
    resize: "vertical"
  },
  error: { color: "var(--dsw-alias-state-error-primary, #d1242f)", fontSize: "13px", lineHeight: "20px", overflowWrap: "anywhere" },
  notice: { fontSize: "12px", lineHeight: "16px", opacity: 0.85, overflowWrap: "anywhere" },
  failedStep: { color: "var(--dsw-alias-state-error-primary, #d1242f)", fontWeight: 600, fontSize: "13px", lineHeight: "20px" },
  sectionLabel: { fontWeight: 600, fontSize: "13px", lineHeight: "20px", display: "block", margin: "8px 0 4px" }
};
function AssistantPanel(props) {
  const active = props?.active !== false;
  const [view, setView] = React.useState(preservedView);
  const [tasks, setTasks] = React.useState([]);
  const [selectedId, setSelectedId] = React.useState(preservedSelectedId);
  const [detail, setDetail] = React.useState(null);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState("");
  const [draft, setDraft] = React.useState(preservedDraft);
  const draftRequestIdRef = React.useRef("");
  const [followup, setFollowup] = React.useState(preservedFollowup);
  const followupRequestIdRef = React.useRef("");
  const [workflows, setWorkflows] = React.useState(null);
  const [workflowsError, setWorkflowsError] = React.useState("");
  const [startingIds, setStartingIds] = React.useState({});
  const [starts, setStarts] = React.useState([]);
  const startRequestIdsRef = React.useRef(null);
  const startingRef = React.useRef(null);
  const [orchRuns, setOrchRuns] = React.useState(null);
  const [orchError, setOrchError] = React.useState("");
  const [continuingIds, setContinuingIds] = React.useState({});
  const continueRequestIdsRef = React.useRef(null);
  const continuingRef = React.useRef(null);
  const [detailOpen, setDetailOpen] = React.useState(false);
  const scrollRef = React.useRef(null);
  const [harnessInfo, setHarnessInfo] = React.useState(() => {
    const fresh = currentHarnessInfo();
    return fresh.id ? fresh : { id: preservedHarnessId, label: preservedHarnessId ? catalogLabelForHarness(preservedHarnessId) || BOT_DISPLAY_NAME_DEFAULTS[preservedHarnessId] || "" : "" };
  });
  const [botNames, setBotNames] = React.useState(() => preservedBotNames ?? readBotDisplayNames());
  const [editingBotName, setEditingBotName] = React.useState(false);
  const [botNameDraft, setBotNameDraft] = React.useState("");
  const harnessId = harnessInfo?.id || "";
  const botDisplayName = resolveBotDisplayName(harnessId, botNames, harnessInfo?.label);
  const shownBotName = botDisplayName || "Bot";
  const loadTasks = React.useCallback(async () => {
    try {
      setTasks(normalizeTasks(await assistantGet("personal-assistant/tasks")));
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  const loadWorkflows = React.useCallback(async () => {
    try {
      setWorkflows(normalizeWorkflows(await assistantApi("GET", "workflow-studio/workflows", void 0, WORKFLOW_TIMEOUT_MS)));
      setWorkflowsError("");
    } catch (e) {
      setWorkflowsError(workflowErrorText(e));
    }
  }, []);
  const loadOrchestration = React.useCallback(async () => {
    try {
      setOrchRuns(normalizeOrchestration(await assistantApi("GET", "workflow-studio/orchestration?limit=12", void 0, WORKFLOW_TIMEOUT_MS)));
      setOrchError("");
    } catch (e) {
      setOrchError(workflowErrorText(e));
    }
  }, []);
  const loadDetail = React.useCallback(async (id) => {
    if (!id) return;
    try {
      const normalized = normalizeDetail(await assistantGet("personal-assistant/tasks/" + encodeURIComponent(id)));
      setDetail(normalized);
      if (normalized.receiptMissing) setNotice("\u4E0A\u6B21\u63D0\u4EA4\u7ED3\u679C\u5F85\u786E\u8BA4\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4");
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  const loadAll = React.useCallback(() => {
    void loadTasks();
    void loadWorkflows();
    void loadOrchestration();
  }, [loadTasks, loadWorkflows, loadOrchestration]);
  React.useEffect(() => {
    if (active) loadAll();
  }, [active, loadAll]);
  React.useEffect(() => {
    try {
      const el = scrollRef.current;
      if (el && preservedScrollTop) el.scrollTop = preservedScrollTop;
    } catch {
    }
  }, []);
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return void 0;
    const onHarness = (event) => {
      setHarnessInfo(harnessInfoFromDetail(event.detail));
      setEditingBotName(false);
      setBotNameDraft("");
    };
    const onStorage = (event) => {
      if (event.key !== null && event.key !== "cmc.dsh.harness.catalog" && event.key !== "cmc.dsh.harness" && event.key !== BOT_NAME_STORAGE_KEY) return;
      setHarnessInfo(currentHarnessInfo());
      if (event.key === BOT_NAME_STORAGE_KEY || event.key === null) setBotNames(readBotDisplayNames());
    };
    const onSeeded = () => {
      setBotNames(preservedBotNames ?? readBotDisplayNames());
    };
    window.addEventListener("cmc:harness", onHarness);
    window.addEventListener("cmc:harness-change", onHarness);
    window.addEventListener("storage", onStorage);
    window.addEventListener("cmc:settings-seeded", onSeeded);
    return () => {
      window.removeEventListener("cmc:harness", onHarness);
      window.removeEventListener("cmc:harness-change", onHarness);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("cmc:settings-seeded", onSeeded);
    };
  }, []);
  const rememberScroll = (event) => {
    try {
      preservedScrollTop = event.currentTarget.scrollTop;
    } catch {
    }
  };
  const selectView = (next) => {
    preservedView = next;
    setView(next);
  };
  const startEditBotName = () => {
    setBotNameDraft(botDisplayName);
    setEditingBotName(true);
  };
  const cancelBotNameEdit = () => {
    setEditingBotName(false);
    setBotNameDraft("");
  };
  const saveBotName = () => {
    const name = botNameDraft.trim().slice(0, 64);
    if (!harnessId || !name) return;
    setBotNames(persistBotDisplayNames({ ...botNames, [harnessId]: name }));
    setEditingBotName(false);
    setBotNameDraft("");
  };
  const restoreBotName = () => {
    if (!harnessId) return;
    setBotNames(persistBotDisplayNames(deleteBotDisplayName(harnessId, botNames)));
    setEditingBotName(false);
    setBotNameDraft("");
  };
  const selectTask = (id) => {
    preservedSelectedId = id;
    setSelectedId(id);
    setDetail(null);
    setDetailOpen(true);
    void loadDetail(id);
  };
  const startWorkflow = async (workflow) => {
    if (!workflow.id) return;
    if (!startingRef.current) startingRef.current = {};
    const starting = startingRef.current;
    if (starting[workflow.id]) return;
    starting[workflow.id] = true;
    if (!startRequestIdsRef.current) startRequestIdsRef.current = {};
    const requestIds = startRequestIdsRef.current;
    if (!requestIds[workflow.id]) requestIds[workflow.id] = newWorkflowStartRequestId();
    const requestId = requestIds[workflow.id];
    setStartingIds((prev) => ({ ...prev, [workflow.id]: true }));
    try {
      const receipt = await requestWorkflowStart(workflow, requestId);
      if (!receipt) throw new Error("\u542F\u52A8\u56DE\u6267\u7F3A\u5C11\u8FD0\u884C\u7F16\u53F7\uFF0C\u7ED3\u679C\u5F85\u786E\u8BA4");
      delete requestIds[workflow.id];
      setStarts((prev) => [
        ...prev.filter((r) => r.workflowId !== workflow.id),
        { workflowId: receipt.workflowId || workflow.id, title: receipt.title || workflow.title, projectPath: workflow.projectPath, state: "started", runId: receipt.id, status: receipt.status, error: "" }
      ]);
    } catch (e) {
      setStarts((prev) => [
        ...prev.filter((r) => r.workflowId !== workflow.id),
        { workflowId: workflow.id, title: workflow.title, projectPath: workflow.projectPath, state: "failed", runId: "", status: "", error: workflowErrorText(e) }
      ]);
    } finally {
      delete starting[workflow.id];
      setStartingIds((prev) => {
        const nextState = { ...prev };
        delete nextState[workflow.id];
        return nextState;
      });
    }
  };
  const continueRun = async (run) => {
    if (!run.runId || run.continuation.action !== "retry") return;
    if (!continuingRef.current) continuingRef.current = {};
    const continuing = continuingRef.current;
    if (continuing[run.runId]) return;
    continuing[run.runId] = true;
    if (!continueRequestIdsRef.current) continueRequestIdsRef.current = {};
    const requestIds = continueRequestIdsRef.current;
    if (!requestIds[run.runId]) requestIds[run.runId] = newWorkflowStartRequestId();
    const requestId = requestIds[run.runId];
    setContinuingIds((prev) => ({ ...prev, [run.runId]: true }));
    setError("");
    try {
      await requestWorkflowContinue(run, requestId);
      delete requestIds[run.runId];
      setNotice("\u5DF2\u63A5\u7EED\u300C" + run.title + "\u300D");
      void loadOrchestration();
    } catch (e) {
      setError(workflowErrorText(e));
    } finally {
      delete continuing[run.runId];
      setContinuingIds((prev) => {
        const nextState = { ...prev };
        delete nextState[run.runId];
        return nextState;
      });
    }
  };
  const sendCoordinate = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (!draftRequestIdRef.current) draftRequestIdRef.current = newRequestId();
    setBusy("coordinate");
    setError("");
    setNotice("");
    try {
      const result = await assistantApi("POST", "personal-assistant/tasks", { coordinate: true, text, requestId: draftRequestIdRef.current });
      draftRequestIdRef.current = "";
      preservedDraft = "";
      setDraft("");
      await loadTasks();
      const id = str(result?.task?.id || result?.id || "");
      if (id) {
        preservedSelectedId = id;
        setSelectedId(id);
        setDetailOpen(true);
        selectView("tasks");
        await loadDetail(id);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };
  const sendFollowup = async () => {
    const text = followup.trim();
    if (!text || busy || !selectedId) return;
    if (!followupRequestIdRef.current) followupRequestIdRef.current = newRequestId();
    setBusy("continue");
    setError("");
    setNotice("");
    try {
      await assistantApi("POST", "personal-assistant/tasks/" + encodeURIComponent(selectedId) + "/continue", { text, requestId: followupRequestIdRef.current });
      followupRequestIdRef.current = "";
      preservedFollowup = "";
      setFollowup("");
      await loadDetail(selectedId);
      await loadTasks();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };
  const answerApproval = async (approvalId, decision) => {
    if (busy || !selectedId) return;
    setBusy("approve-" + approvalId);
    setError("");
    try {
      await assistantApi("POST", "personal-assistant/tasks/" + encodeURIComponent(selectedId) + "/approve", { approvalId, decision });
      await loadDetail(selectedId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };
  const stopTask = async () => {
    if (busy || !selectedId) return;
    setBusy("stop");
    setError("");
    try {
      await assistantApi("POST", "personal-assistant/tasks/" + encodeURIComponent(selectedId) + "/stop", {});
      await loadDetail(selectedId);
      await loadTasks();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };
  const focusRun = orchRuns?.[0] || null;
  const otherRuns = (orchRuns || []).slice(1, 4);
  const renderRunRow = (run, primary) => {
    const blockerFailed = Boolean(run.blocker && (run.blocker.status === "failed" || run.blocker.status === "error" || run.blocker.kind === "failed" || run.status === "failed" || run.status === "error"));
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-assistant-task", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-main", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { className: "cmc-assistant-task-title", children: run.title }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-meta", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(RunStatePill, { status: run.status, label: runStatusLabel(run.status) }),
          run.progress.total > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
            "\u5DF2\u5B8C\u6210 ",
            run.progress.done,
            "/",
            run.progress.total
          ] }) : null,
          run.updatedAt ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-assistant-task-time", children: run.updatedAt }) : null
        ] }),
        run.blocker ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", { className: "cmc-assistant-task-note", style: blockerFailed ? styles.failedStep : void 0, children: [
          "\u5361\u5728\u7B2C",
          run.blocker.ordinal || "\u2014",
          "\u6B65\u300C",
          run.blocker.title,
          "\u300D",
          run.blocker.status && run.blocker.status !== run.status ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
            "\uFF08",
            runStatusLabel(run.blocker.status),
            "\uFF09"
          ] }) : null
        ] }) : null,
        run.next && run.next.nodeId !== run.blocker?.nodeId ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", { className: "cmc-assistant-task-note", children: [
          "\u4E0B\u4E00\u6B65 \u7B2C",
          run.next.ordinal || "\u2014",
          "\u6B65\u300C",
          run.next.title,
          "\u300D"
        ] }) : null,
        run.continuation.action !== "retry" && run.continuation.reason ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "cmc-assistant-task-note", children: run.continuation.reason }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-actions", children: [
        run.continuation.action === "retry" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, disabled: Boolean(continuingIds[run.runId]), onClick: () => void continueRun(run), children: continuingIds[run.runId] ? "\u63A5\u7EED\u4E2D\u2026" : run.continuation.reason || "\u63A5\u7EED\u8FD0\u884C" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, onClick: () => openWorkflows({ workflowId: run.workflowId, runId: run.runId }), children: "\u6253\u5F00\u81EA\u52A8\u5316" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => openHuddle({ workflowId: run.workflowId, runId: run.runId }), children: "\u534F\u4F5C\u53F0" })
      ] })
    ] }, run.runId);
  };
  const runView = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_jsx_runtime.Fragment, { children: orchError && !orchRuns ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.error, role: "alert", children: orchError }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, marginTop: "6px" }, onClick: () => void loadOrchestration(), children: "\u91CD\u8BD5" })
  ] }) : !orchRuns ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u8BFB\u53D6\u4E2D\u2026" }) : orchRuns.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u6682\u65E0\u8FD0\u884C" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    focusRun ? renderRunRow(focusRun, true) : null,
    otherRuns.map((run) => renderRunRow(run, false))
  ] }) });
  const workflowsView = /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", gap: "6px", marginBottom: "6px", flexWrap: "wrap" }, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, onClick: () => openAutomations(), children: "\u6253\u5F00\u81EA\u52A8\u5316" }) }),
    workflowsError ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.error, role: "alert", children: workflowsError }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, marginTop: "6px" }, disabled: Object.keys(startingIds).length > 0, onClick: () => void loadWorkflows(), children: "\u91CD\u8BD5" })
    ] }) : null,
    !workflows && !workflowsError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u8BFB\u53D6\u4E2D\u2026" }) : null,
    workflows && workflows.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u6682\u65E0\u53EF\u542F\u52A8\u7684\u5DE5\u4F5C\u6D41" }) : null,
    (workflows || []).map((workflow) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-assistant-task", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-main", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { className: "cmc-assistant-task-title", children: workflow.title }),
        workflow.projectPath ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "cmc-assistant-task-note", children: workflow.projectPath }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-assistant-task-actions", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: Boolean(startingIds[workflow.id]), onClick: () => void startWorkflow(workflow), children: startingIds[workflow.id] ? "\u542F\u52A8\u4E2D\u2026" : "\u542F\u52A8" }) })
    ] }, workflow.id)),
    starts.map((record) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-assistant-task", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-main", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { className: "cmc-assistant-task-title", children: record.title }),
        record.state === "started" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-meta", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(RunStatePill, { status: record.status, label: "\u5DF2\u542F\u52A8" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
            record.status,
            " \xB7 \u8FD0\u884C ",
            record.runId
          ] })
        ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-meta", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(RunStatePill, { status: "failed", label: "\u542F\u52A8\u5931\u8D25" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: record.error })
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-actions", children: [
        record.state === "failed" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: Boolean(startingIds[record.workflowId]), onClick: () => void startWorkflow({ id: record.workflowId, title: record.title, projectPath: record.projectPath }), children: "\u91CD\u8BD5\u542F\u52A8" }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, onClick: () => openWorkflows({ workflowId: record.workflowId, runId: record.runId }), children: "\u6253\u5F00\u81EA\u52A8\u5316" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => openHuddle({ workflowId: record.workflowId, runId: record.runId }), children: "\u534F\u4F5C\u53F0" })
      ] })
    ] }, record.workflowId))
  ] });
  const taskTerminalStates = ["completed", "settled", "succeeded", "done", "failed", "error", "errored", "stopped", "cancelled", "interrupted"];
  const taskGroups = [
    { label: "\u8FDB\u884C\u4E2D", rows: tasks.filter((t) => !taskTerminalStates.includes(str(t.state))) },
    { label: "\u5DF2\u7ED3\u675F", rows: tasks.filter((t) => taskTerminalStates.includes(str(t.state))) }
  ].filter((g) => g.rows.length > 0);
  const renderTaskRow = (task) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "button",
    {
      type: "button",
      className: "cmc-assistant-task cmc-assistant-task-row",
      style: task.id === selectedId ? styles.rowSelected : void 0,
      "aria-pressed": task.id === selectedId ? "true" : "false",
      onClick: () => selectTask(task.id),
      children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-assistant-task-main", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-assistant-task-title", children: task.title || task.id }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-assistant-task-meta", children: [
          task.mode === "coordinate" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: shownBotName }) : null,
          task.state ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(RunStatePill, { status: task.state, label: task.state }) : null,
          task.model ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: task.model }) : null,
          task.createdAt ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: task.createdAt }) : null
        ] })
      ] })
    },
    task.id
  );
  const tasksView = /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-split", "data-cmc-assistant-detail-open": detailOpen ? "true" : "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-assistant-md-list", style: styles.listPane, onScroll: rememberScroll, children: tasks.length ? taskGroups.map((group) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: styles.sectionLabel, children: group.label }),
      group.rows.map(renderTaskRow)
    ] }, group.label)) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u6682\u65E0\u4EFB\u52A1" }) }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-assistant-md-detail", style: styles.detailPane, onScroll: rememberScroll, children: detail ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-assistant-detail-back", style: styles.smallButton, onClick: () => setDetailOpen(false), children: "\u8FD4\u56DE\u4EFB\u52A1\u5217\u8868" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "6px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { fontWeight: 600 }, children: "\u5F53\u524D\u4EFB\u52A1" }),
        detail.task?.state ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(RunStatePill, { status: detail.task.state, label: detail.task.state }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: 1 } }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void loadDetail(selectedId), children: "\u5237\u65B0" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void stopTask(), children: "\u505C\u6B62" })
      ] }),
      detail.approvals.map((approval) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-assistant-task", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-main", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { className: "cmc-assistant-task-title", children: approval.title }),
          approval.detail ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "cmc-assistant-task-note", children: approval.detail }) : null
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-task-actions", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void answerApproval(approval.id, "accept"), children: "\u5141\u8BB8\u4E00\u6B21" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void answerApproval(approval.id, "decline"), children: "\u62D2\u7EDD" })
        ] })
      ] }, approval.id)),
      detail.messages.map((m, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-message", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.meta, children: m.role === "user" ? "\u6211" : shownBotName }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-assistant-message-body", children: m.text })
      ] }, i)),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("label", { style: styles.sectionLabel, htmlFor: "cmc-assistant-followup-input", children: "\u7EE7\u7EED\u8FFD\u95EE" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "textarea",
        {
          id: "cmc-assistant-followup-input",
          style: styles.detailTextarea,
          value: followup,
          onChange: (e) => {
            preservedFollowup = e.target.value;
            setFollowup(e.target.value);
          },
          placeholder: "\u8865\u5145\u8981\u6C42\u2026"
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", gap: "6px", marginTop: "6px" }, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy || !followup.trim(), onClick: () => void sendFollowup(), children: "\u53D1\u9001\u8FFD\u95EE" }) })
    ] }) : detailOpen ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.meta, children: "\u8BFB\u53D6\u4E2D\u2026" }) : null })
  ] });
  const viewTabs = [
    { key: "run", label: "\u5F53\u524D\u8FD0\u884C" },
    { key: "workflows", label: "\u5FEB\u6377\u542F\u52A8" },
    { key: "tasks", label: "\u4EFB\u52A1" }
  ];
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "div",
    {
      className: "cmc-assistant-console",
      "data-cmc-assistant-detail-open": detailOpen ? "true" : "false",
      style: styles.shell,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: editingBotName ? { ...styles.topBar, flexWrap: "wrap" } : styles.topBar, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "Bot" }),
          editingBotName ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                "aria-label": "Bot \u663E\u793A\u540D",
                style: styles.nameInput,
                value: botNameDraft,
                onChange: (e) => setBotNameDraft(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    saveBotName();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelBotNameEdit();
                  }
                }
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !botNameDraft.trim(), onClick: saveBotName, children: "\u4FDD\u5B58" }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: cancelBotNameEdit, children: "\u53D6\u6D88" }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: restoreBotName, children: "\u6062\u590D\u9ED8\u8BA4" })
          ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
            botDisplayName ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-assistant-head-name", style: styles.headName, title: botDisplayName, children: botDisplayName }) : null,
            harnessId ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, "aria-label": "\u6539\u540D", onClick: startEditBotName, children: "\u6539\u540D" }) : null
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: 1, minWidth: 0 } }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-assistant-icon-btn", style: styles.iconButton, "aria-label": "\u5237\u65B0", title: "\u5237\u65B0", onClick: loadAll, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(AssistantRefreshIcon, {}) })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-assistant-viewtabs", style: styles.viewTabs, role: "tablist", "aria-label": "Bot\u89C6\u56FE", children: viewTabs.map((tab) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": view === tab.key ? "true" : "false",
            style: styles.viewTab,
            onClick: () => selectView(tab.key),
            children: tab.label
          },
          tab.key
        )) }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.main, children: view === "tasks" ? tasksView : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { ref: scrollRef, className: "cmc-assistant-scroll", style: styles.scroll, onScroll: rememberScroll, children: view === "workflows" ? workflowsView : runView }) }),
        notice ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { ...styles.notice, padding: "4px 16px 0" }, role: "status", children: notice }) : null,
        error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { ...styles.error, padding: "4px 16px 0" }, role: "alert", children: error }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-assistant-composer", style: styles.composer, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "textarea",
            {
              id: "cmc-assistant-coordinate-input",
              "aria-label": `\u5411${shownBotName}\u53D1\u9001\u6D88\u606F`,
              style: styles.textarea,
              value: draft,
              onChange: (e) => {
                preservedDraft = e.target.value;
                setDraft(e.target.value);
              },
              placeholder: `\u53D1\u7ED9${shownBotName}\u2026`
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "button",
            {
              type: "button",
              style: styles.sendButton,
              "aria-label": `\u5411${shownBotName}\u53D1\u9001`,
              disabled: !!busy || !draft.trim(),
              onClick: () => void sendCoordinate(),
              children: "\u53D1\u9001"
            }
          )
        ] })
      ]
    }
  );
}
function AssistantRightBody(props) {
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "div",
    {
      className: "cmc-assistant-right",
      style: styles.rightShell,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: ASSISTANT_PANEL_CSS }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(AssistantPanel, { active: tabActive })
      ]
    }
  );
}
function AssistantRightTabTitle() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: ASSISTANT_TAB_TITLE });
}
function AssistantTrigger() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.trigger, title: "Bot", "aria-label": "Bot", onClick: () => openAssistantRightPanel(), children: "Bot" });
}
function effectOrRun(ctx, fn, label) {
  if (typeof ctx.effect === "function") ctx.effect(fn, label);
  else fn();
}
function apply(ctx) {
  try {
    ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
      name: "sidebar.footer.action",
      id: "cmc-assistant",
      order: 60,
      inject: () => ({})
    }, AssistantTrigger));
  } catch (error) {
    console.error("[cmc-assistant] \u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(assistantTabDefinition()), "assistant: right tab type");
  } catch (error) {
    console.error("[cmc-assistant] \u53F3\u4FA7\u9875\u7B7E\u7C7B\u578B\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: ASSISTANT_TAB_ID
    }, AssistantRightBody));
  } catch (error) {
    console.error("[cmc-assistant] \u53F3\u4FA7\u9762\u677F\u6B63\u6587\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
      name: "sidebar.right.pane.tab.title",
      key: ASSISTANT_TAB_ID
    }, AssistantRightTabTitle));
  } catch (error) {
    console.error("[cmc-assistant] \u53F3\u4FA7\u9762\u677F\u6807\u9898\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onOpenRight = (event) => {
        void event;
        openAssistantRightTab(ctx);
      };
      const onOpenPanel = (event) => {
        const raw = event.detail;
        const kind = raw?.kind;
        if (kind === "assistant" || kind === "coordinate") {
          openAssistantRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(ASSISTANT_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel(["assistant", "coordinate"], onOpenPanel);
        return () => {
          window.removeEventListener(ASSISTANT_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, "assistant: open relay");
    }
  } catch (error) {
    console.error("[cmc-assistant] \u53F3\u4FA7\u9762\u677F\u5165\u53E3\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
}
var inject = ["slots", "sidebarRight", "sidebarRightTabs"];
var __cmcAssistant = {
  assistantGet,
  assistantApi,
  normalizeTasks,
  normalizeDetail,
  normalizeWorkflows,
  workflowStartBody,
  newWorkflowStartRequestId,
  normalizeStartReceipt,
  requestWorkflowStart,
  workflowErrorText,
  openWorkflows,
  openAutomations,
  openHuddle,
  AssistantPanel,
  AssistantTrigger,
  AssistantRightBody,
  AssistantRightTabTitle,
  errorText,
  newRequestId,
  normalizeOrchestration,
  orchestrationTier,
  workflowContinueBody,
  requestWorkflowContinue,
  runStatusLabel,
  assistantTabDefinition,
  openAssistantRightTab,
  openAssistantRightPanel,
  ASSISTANT_TAB_ID,
  ASSISTANT_TAB_KIND,
  ASSISTANT_TAB_TITLE,
  ASSISTANT_OPEN_RIGHT_EVENT,
  styles,
  ASSISTANT_PANEL_CSS,
  runStatusDotColor,
  StatusDot,
  RunStatePill,
  AssistantRefreshIcon,
  BOT_NAME_STORAGE_KEY,
  BOT_DISPLAY_NAME_DEFAULTS,
  normalizeBotDisplayNames,
  defaultBotDisplayName,
  resolveBotDisplayName,
  deleteBotDisplayName,
  readBotDisplayNames,
  writeBotDisplayNames,
  persistBotDisplayNames,
  currentHarnessInfo,
  harnessIdFromDetail,
  harnessInfoFromDetail
};

		return module.exports;
	}
});
