// @cmc/overview — built from plugins-src/@cmc/overview/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/overview",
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

// plugins-src/@cmc/overview/src/client.tsx
var client_exports = {};
__export(client_exports, {
  AgentInstructionsPanel: () => AgentInstructionsPanel,
  GatewaySettingsPanel: () => GatewaySettingsPanel,
  OverviewPanel: () => OverviewPanel,
  OverviewRightBody: () => OverviewRightBody,
  OverviewTabTitle: () => OverviewTabTitle,
  OverviewTrigger: () => OverviewTrigger,
  SettingsSection: () => SettingsSection,
  __cmcOverview: () => __cmcOverview,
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

// plugins-src/@cmc/overview/src/client.tsx
var React = __toESM(require("react"), 1);
var import_jsx_runtime = require("react/jsx-runtime");
var REQUEST_TIMEOUT_MS = 1e4;
var str = (v) => typeof v === "string" ? v : "";
var num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
var OVERVIEW_TAB_ID = "@cmc/overview/right";
var OVERVIEW_TAB_KIND = "cmcOverview";
var OVERVIEW_TAB_TITLE = "\u7BA1\u7406\u603B\u89C8";
var OVERVIEW_OPEN_RIGHT_EVENT = "cmc-overview:open-right";
var OVERVIEW_PANEL_KIND = "manage";
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u603B\u89C8\u6682\u65F6\u8BFB\u4E0D\u5230\uFF1B\u5355\u804A\u4E0D\u53D7\u5F71\u54CD";
  }
  return message ? message.slice(0, 200) : "\u8BFB\u53D6\u5931\u8D25";
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("\u7F51\u5173\u8BF7\u6C42\u8D85\u65F6")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function overviewGet(path) {
  const full = "/api/console-management/" + path;
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    return withTimeout(bridge.api("GET", full), REQUEST_TIMEOUT_MS);
  }
  const headers = {};
  try {
    const token = window.localStorage?.getItem("cmc.token") || "";
    if (token) headers.Authorization = "Bearer " + token;
  } catch {
  }
  const response = await window.fetch(full, { headers, credentials: "same-origin" });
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
var SETTINGS_FAST_TARGET = "/api/settings/fast";
var SETTINGS_CAPACITY_RETRY_TARGET = "/api/settings/capacity-retry";
var SETTINGS_APPROVAL_SUMMARY_TARGET = "/api/settings/approval-summary";
var SETTINGS_REMOTE_APPROVAL_TARGET = "/api/settings/remote-approval";
var SETTINGS_HARNESS_ACCESS_TARGET = "/api/settings/harness-access";
var AGENT_INSTRUCTION_AGENTS = [
  { agent: "codex", name: "Codex" },
  { agent: "claude", name: "Claude Code" },
  { agent: "antigravity", name: "Antigravity Cli" },
  { agent: "grok", name: "Grok Build" },
  { agent: "deepseek", name: "DeepSeek Harness" },
  { agent: "hermes", name: "Hermes" },
  { agent: "opencode", name: "OpenCode" },
  { agent: "zcode", name: "ZCode" },
  { agent: "pi", name: "Pi" },
  { agent: "commandcode", name: "Command Code" }
];
function agentInstructionTarget(agent) {
  return "/api/agent-instructions?scope=global&agent=" + encodeURIComponent(agent);
}
async function gatewaySettingsApi(method, target, body) {
  const bridge = window.dshChat;
  if (!bridge || typeof bridge.api !== "function") throw new Error("\u7F51\u5173\u8BBE\u7F6E\u9700\u5728\u684C\u9762\u7AEF\u6253\u5F00");
  return withTimeout(bridge.api(method, target, body), REQUEST_TIMEOUT_MS);
}
function normalizeAgentInstructions(payload) {
  return { scope: str(payload?.scope), file: str(payload?.file), content: str(payload?.content), revision: str(payload?.revision) };
}
function normalizeFast(payload) {
  return payload?.fast === true ? true : payload?.fast === false ? false : null;
}
function normalizeCapacityRetry(payload) {
  return {
    enabled: payload?.enabled === true,
    pendingRetries: typeof payload?.pendingRetries === "number" && Number.isFinite(payload.pendingRetries) ? payload.pendingRetries : null
  };
}
function normalizeApprovalSummary(payload) {
  const row = payload?.summary && typeof payload.summary === "object" ? payload.summary : {};
  return {
    approvalPolicy: str(row.approvalPolicy),
    approvalLabel: str(row.approvalLabel),
    approvalRisk: str(row.approvalRisk) || "unknown",
    sandboxMode: str(row.sandboxMode),
    sandboxLabel: str(row.sandboxLabel),
    networkAccess: row.networkAccess === true,
    summary: str(row.summary),
    recommendation: str(row.recommendation)
  };
}
function normalizeRemoteApproval(payload) {
  return {
    desktopAutoApprove: payload?.desktopAutoApprove === true,
    bridgeConfigured: payload?.bridgeConfigured === true,
    connected: payload?.connected === true
  };
}
function normalizeHarnessAccess(payload) {
  const rows = Array.isArray(payload?.agents) ? payload.agents : [];
  return rows.map((row) => ({
    agent: str(row?.agent),
    name: str(row?.name || row?.agent),
    enabled: row?.enabled === true
  })).filter((row) => Boolean(row.agent));
}
function approvalRiskText(risk) {
  if (risk === "low") return "\u4F4E\u98CE\u9669";
  if (risk === "medium") return "\u4E2D\u98CE\u9669";
  if (risk === "high") return "\u9AD8\u98CE\u9669";
  return "\u98CE\u9669\u672A\u77E5";
}
function approvalRiskState(risk) {
  if (risk === "low") return "completed";
  if (risk === "medium") return "waiting_approval";
  if (risk === "high") return "failed";
  return "idle";
}
function normalizeState(payload) {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  const gateway = payload?.gateway && typeof payload.gateway === "object" ? payload.gateway : {};
  const gatewayText = typeof gateway.port === "number" ? `127.0.0.1:${gateway.port}` : str(gateway.state || gateway.status || gateway.url || "");
  return {
    version: str(payload?.version),
    model: [str(payload?.config?.provider), str(payload?.config?.model)].filter(Boolean).join(" / "),
    modelsTotal: models.length,
    modelsEnabled: models.filter((m) => m?.enabled !== false).length,
    providersCount: Array.isArray(payload?.providers) ? payload.providers.length : 0,
    accountsCount: Array.isArray(payload?.accounts) ? payload.accounts.length : 0,
    eventsCount: Array.isArray(payload?.events) ? payload.events.length : 0,
    memoryMB: num(payload?.memoryMB),
    catalogSource: str(payload?.catalogSource),
    gatewayText
  };
}
function normalizeHealth(payload) {
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.agents) ? payload.agents : Array.isArray(payload?.harnesses) ? payload.harnesses : Array.isArray(payload?.items) ? payload.items : [];
  return rows.map((row) => ({
    id: str(row?.id || row?.agent || row?.harness || row?.name),
    name: str(row?.name || row?.id || row?.agent || row?.harness) || "\u672A\u77E5",
    status: str(row?.status || row?.state) || (row?.available === false ? "\u4E0D\u53EF\u7528" : row?.available === true ? "\u53EF\u7528" : ""),
    detail: str(row?.error || row?.message || row?.model || "")
  })).filter((row) => row.id || row.name !== "\u672A\u77E5");
}
function statusTone(status) {
  const text = str(status).trim().toLowerCase();
  if (!text) return "unknown";
  if (/不可用|失败|异常|离线|错误|error|fail|unavailable|offline|crash/.test(text)) return "error";
  if (/可用|正常|在线|运行|就绪|健康|ok|ready|healthy|available|running|online/.test(text)) return "ok";
  if (/等待|启动|降级|警告|warn|pending|starting|degraded|busy/.test(text)) return "warn";
  return "unknown";
}
function chipTone(status) {
  const tone = statusTone(status);
  if (tone === "ok") return "ok";
  if (tone === "warn") return "warn";
  if (tone === "error") return "danger";
  return "neutral";
}
function workStateKey(status) {
  const tone = statusTone(status);
  if (tone === "ok") return "completed";
  if (tone === "warn") return "waiting_approval";
  if (tone === "error") return "failed";
  return "idle";
}
function OverviewRefreshIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" })
  ] });
}
var OVERVIEW_PANEL_CSS = `
.cmc-overview-right { container-type: inline-size; container-name: cmc-overview-right; }
.cmc-overview-right button, .cmc-overview-right input, .cmc-overview-right select { min-height: 24px; }
.cmc-overview-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-overview-right [hidden] { display: none !important; }
.cmc-overview-right .cmc-overview-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; box-sizing: border-box; min-width: 0; box-shadow: none; }
.cmc-overview-right .cmc-overview-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-overview-right .cmc-overview-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-overview-right .cmc-overview-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-overview-right .cmc-overview-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-overview-right .cmc-overview-state[data-state="running"]::before, .cmc-overview-right .cmc-overview-state[data-state="starting"]::before, .cmc-overview-right .cmc-overview-state[data-state="queued"]::before, .cmc-overview-right .cmc-overview-state[data-state="pending"]::before, .cmc-overview-right .cmc-overview-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-overview-right .cmc-overview-state[data-state="running"], .cmc-overview-right .cmc-overview-state[data-state="completed"], .cmc-overview-right .cmc-overview-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-overview-right .cmc-overview-state[data-state="completed"]::before, .cmc-overview-right .cmc-overview-state[data-state="settled"]::before { content: "\u2713"; }
.cmc-overview-right .cmc-overview-state[data-state="waiting_approval"], .cmc-overview-right .cmc-overview-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-overview-right .cmc-overview-state[data-state="waiting_approval"]::before, .cmc-overview-right .cmc-overview-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-overview-right .cmc-overview-state[data-state="failed"], .cmc-overview-right .cmc-overview-state[data-state="error"], .cmc-overview-right .cmc-overview-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-overview-right .cmc-overview-state[data-state="failed"]::before, .cmc-overview-right .cmc-overview-state[data-state="error"]::before, .cmc-overview-right .cmc-overview-state[data-state="timeout"]::before { content: "\xD7"; }
.cmc-overview-right .cmc-overview-state[data-state="interrupted"]::before, .cmc-overview-right .cmc-overview-state[data-state="cancelled"]::before, .cmc-overview-right .cmc-overview-state[data-state="canceled"]::before { content: "\u25A0"; }
.cmc-overview-right .cmc-overview-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-field-label { display: block; font-size: 12px; font-weight: 600; margin: 0 0 4px; }
.cmc-overview-right .cmc-overview-select, .cmc-overview-right .cmc-overview-textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); border-radius: 8px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; padding: 6px 8px; }
.cmc-overview-right .cmc-overview-select { margin-bottom: 8px; }
.cmc-overview-right .cmc-overview-textarea { min-height: 140px; resize: vertical; }
.cmc-overview-right .cmc-overview-textarea:disabled, .cmc-overview-right .cmc-overview-select:disabled { opacity: .6; }
.cmc-overview-right .cmc-overview-setting-row { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; }
.cmc-overview-right .cmc-overview-setting-text { flex: 1 1 auto; min-width: 0; }
.cmc-overview-right .cmc-overview-switch { flex: none; width: 18px; height: 18px; margin: 0; accent-color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-overview-right .cmc-overview-access-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-access-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
.cmc-overview-right .cmc-overview-access-name { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@container cmc-overview-right (max-width: 480px) {
  .cmc-overview-right .cmc-overview-top-summary { display: none !important; }
  .cmc-overview-right .cmc-overview-work-card { padding: 10px 12px; }
}
@container cmc-overview-right (min-width: 720px) {
  .cmc-overview-right .cmc-overview-work-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; align-items: start; }
}
@media (forced-colors: active) {
  .cmc-overview-right .cmc-overview-work-card, .cmc-overview-right .cmc-overview-state { border: 1px solid CanvasText; }
  .cmc-overview-right :focus-visible { outline-color: Highlight; }
}
`;
var styles = {
  trigger: {
    fontSize: "12px",
    padding: "2px 6px",
    borderRadius: "6px",
    border: "1px solid transparent",
    background: "transparent",
    cursor: "pointer",
    color: "inherit",
    whiteSpace: "nowrap",
    display: "flex",
    width: "100%",
    boxSizing: "border-box",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "4px",
    textAlign: "left"
  },
  rightShell: {
    width: "100%",
    height: "100%",
    minWidth: 0,
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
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
    minWidth: 0,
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
  sectionTitle: { fontWeight: 600, margin: "16px 0 4px", fontSize: "12px" },
  rowMeta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "18px", overflowWrap: "anywhere" },
  rowMetaLine: {
    color: "var(--dsw-alias-label-tertiary, inherit)",
    fontSize: "12px",
    lineHeight: "18px",
    display: "block",
    overflowWrap: "anywhere"
  },
  note: { color: "var(--dsw-alias-label-tertiary, inherit)", padding: "8px 2px" },
  error: { color: "var(--dsw-alias-state-error-primary, #d1242f)", padding: "8px 2px" },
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
  scroll: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: "8px 16px",
    boxSizing: "border-box",
    minWidth: 0
  },
  tab: {
    fontSize: "13px",
    padding: "8px 2px 10px",
    borderRadius: "0",
    cursor: "pointer",
    border: "0",
    background: "transparent",
    color: "inherit",
    whiteSpace: "nowrap",
    lineHeight: "1.2",
    position: "relative",
    flex: "0 0 auto"
  },
  tabActive: { color: "var(--dsw-alias-state-info-primary, #2563eb)", fontWeight: 600 }
};
function SettingsSection(props) {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: props.title }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("article", { className: "cmc-overview-work-card", "aria-label": props.title, children: props.children })
  ] });
}
function AgentInstructionsPanel(props) {
  const active = props?.active !== false;
  const [agent, setAgent] = React.useState("codex");
  const [savedContent, setSavedContent] = React.useState("");
  const [content, setContent] = React.useState("");
  const [revision, setRevision] = React.useState("");
  const [file, setFile] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [pendingAgent, setPendingAgent] = React.useState("");
  const [pendingReload, setPendingReload] = React.useState(false);
  const loadedRef = React.useRef(false);
  const dirty = content !== savedContent;
  const lineCount = content ? content.split("\n").length : 1;
  const statusText = dirty ? "\u672A\u4FDD\u5B58" : notice;
  const loadInstructions = React.useCallback(async (targetAgent) => {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const view = normalizeAgentInstructions(await gatewaySettingsApi("GET", agentInstructionTarget(targetAgent)));
      setSavedContent(view.content);
      setContent(view.content);
      setRevision(view.revision);
      setFile(view.file);
    } catch (loadError) {
      setError(errorText(loadError));
      setRevision("");
    } finally {
      setLoading(false);
    }
  }, []);
  React.useEffect(() => {
    if (active && !loadedRef.current) {
      loadedRef.current = true;
      void loadInstructions("codex");
    }
  }, [active, loadInstructions]);
  const saveInstructions = async () => {
    if (loading || saving || !revision || content === savedContent) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await gatewaySettingsApi("PUT", agentInstructionTarget(agent), { content, revision });
      const nextRevision = str(result?.revision);
      if (!nextRevision) throw new Error("\u4FDD\u5B58\u7ED3\u679C\u672A\u786E\u8BA4\uFF0C\u8BF7\u91CD\u65B0\u8F7D\u5165");
      setRevision(nextRevision);
      setSavedContent(content);
      setNotice("\u5DF2\u4FDD\u5B58");
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setSaving(false);
    }
  };
  const discardPending = () => {
    const reload = pendingReload;
    const nextAgent = pendingAgent;
    setPendingReload(false);
    setPendingAgent("");
    if (reload) void loadInstructions(agent);
    else if (nextAgent) {
      setAgent(nextAgent);
      void loadInstructions(nextAgent);
    }
  };
  const cancelPending = () => {
    setPendingReload(false);
    setPendingAgent("");
  };
  const hasPending = pendingReload || Boolean(pendingAgent);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "Agent \u6307\u4EE4", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u5168\u5C40\u6307\u4EE4" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u6309\u52A9\u624B\u4FDD\u5B58\u5168\u5C40\u6307\u4EE4\u6587\u4EF6\uFF1B\u4FDD\u5B58\u65F6\u6838\u5BF9\u7248\u672C\uFF0C\u6587\u4EF6\u88AB\u5916\u90E8\u4FEE\u6539\u9700\u91CD\u65B0\u8F7D\u5165\u3002" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("label", { className: "cmc-overview-field-label", htmlFor: "cmc-overview-agent-select", children: "\u52A9\u624B" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "select",
      {
        id: "cmc-overview-agent-select",
        className: "cmc-overview-select",
        "aria-label": "\u52A9\u624B",
        value: agent,
        disabled: loading || saving,
        onChange: (event) => {
          const next = event.currentTarget.value;
          if (next === agent || loading || saving) return;
          if (dirty) {
            setPendingAgent(next);
            setPendingReload(false);
            return;
          }
          setAgent(next);
          void loadInstructions(next);
        },
        children: AGENT_INSTRUCTION_AGENTS.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: item.agent, children: item.name }, item.agent))
      }
    ),
    file ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: file }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "textarea",
      {
        className: "cmc-overview-textarea",
        "aria-label": "\u5168\u5C40\u6307\u4EE4\u5185\u5BB9",
        placeholder: "\u8F93\u5165 Markdown \u6307\u4EE4",
        value: content,
        disabled: loading || saving || !revision,
        rows: 10,
        onChange: (event) => {
          setContent(event.currentTarget.value);
          setNotice("");
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-meta", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: [statusText, `\u7B2C ${lineCount} \u884C`].filter(Boolean).join(" \xB7 ") }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          style: styles.smallButton,
          disabled: loading || saving || !revision || content === savedContent,
          onClick: () => void saveInstructions(),
          children: "\u4FDD\u5B58"
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          style: styles.smallButton,
          disabled: loading || saving,
          onClick: () => {
            if (dirty) {
              setPendingReload(true);
              setPendingAgent("");
              return;
            }
            void loadInstructions(agent);
          },
          children: "\u91CD\u65B0\u8F7D\u5165"
        }
      )
    ] }),
    hasPending ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-note", role: "alert", children: [
      "\u672A\u4FDD\u5B58\u7684\u4FEE\u6539\u5C06\u4E22\u5931\u3002",
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: { display: "flex", gap: "8px", marginTop: "6px", flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: discardPending, children: "\u653E\u5F03\u5E76\u7EE7\u7EED" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: cancelPending, children: "\u7EE7\u7EED\u7F16\u8F91" })
      ] })
    ] }) : null,
    error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: error }) : null,
    loading ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u6B63\u5728\u8BFB\u53D6\u2026" }) : null
  ] });
}
function GatewaySettingsPanel(props) {
  const active = props?.active !== false;
  const refreshKey = props?.refreshKey || 0;
  const [fast, setFast] = React.useState(null);
  const [fastError, setFastError] = React.useState("");
  const [capacity, setCapacity] = React.useState(null);
  const [capacityError, setCapacityError] = React.useState("");
  const [capacityBusy, setCapacityBusy] = React.useState(false);
  const [approvalSummary, setApprovalSummary] = React.useState(null);
  const [approvalSummaryError, setApprovalSummaryError] = React.useState("");
  const [remoteApproval, setRemoteApproval] = React.useState(null);
  const [remoteApprovalError, setRemoteApprovalError] = React.useState("");
  const [harnessAccess, setHarnessAccess] = React.useState(null);
  const [harnessAccessError, setHarnessAccessError] = React.useState("");
  const loadSettings = React.useCallback(async () => {
    const [fastResult, capacityResult, summaryResult, remoteResult, harnessResult] = await Promise.allSettled([
      gatewaySettingsApi("GET", SETTINGS_FAST_TARGET),
      gatewaySettingsApi("GET", SETTINGS_CAPACITY_RETRY_TARGET),
      gatewaySettingsApi("GET", SETTINGS_APPROVAL_SUMMARY_TARGET),
      gatewaySettingsApi("GET", SETTINGS_REMOTE_APPROVAL_TARGET),
      gatewaySettingsApi("GET", SETTINGS_HARNESS_ACCESS_TARGET)
    ]);
    if (fastResult.status === "fulfilled") {
      setFast(normalizeFast(fastResult.value));
      setFastError("");
    } else setFastError(errorText(fastResult.reason));
    if (capacityResult.status === "fulfilled") {
      setCapacity(normalizeCapacityRetry(capacityResult.value));
      setCapacityError("");
    } else setCapacityError(errorText(capacityResult.reason));
    if (summaryResult.status === "fulfilled") {
      setApprovalSummary(normalizeApprovalSummary(summaryResult.value));
      setApprovalSummaryError("");
    } else setApprovalSummaryError(errorText(summaryResult.reason));
    if (remoteResult.status === "fulfilled") {
      setRemoteApproval(normalizeRemoteApproval(remoteResult.value));
      setRemoteApprovalError("");
    } else setRemoteApprovalError(errorText(remoteResult.reason));
    if (harnessResult.status === "fulfilled") {
      setHarnessAccess(normalizeHarnessAccess(harnessResult.value));
      setHarnessAccessError("");
    } else setHarnessAccessError(errorText(harnessResult.reason));
  }, []);
  React.useEffect(() => {
    if (active) void loadSettings();
  }, [active, refreshKey, loadSettings]);
  const onCapacityChange = async (checked) => {
    if (!capacity || capacityBusy) return;
    const previous = capacity.enabled;
    setCapacityBusy(true);
    setCapacityError("");
    setCapacity((current) => current ? { ...current, enabled: checked } : current);
    try {
      const view = normalizeCapacityRetry(await gatewaySettingsApi("PUT", SETTINGS_CAPACITY_RETRY_TARGET, { enabled: checked }));
      setCapacity((current) => ({ enabled: view.enabled, pendingRetries: view.pendingRetries ?? current?.pendingRetries ?? null }));
    } catch (capacityChangeError) {
      setCapacity((current) => current ? { ...current, enabled: previous } : current);
      setCapacityError(errorText(capacityChangeError));
    } finally {
      setCapacityBusy(false);
    }
  };
  const fastState = fast === true ? "completed" : "idle";
  const fastText = fast === true ? "Fast \u5DF2\u5F00\u542F" : fast === false ? "\u6807\u51C6" : "\u672A\u77E5";
  const remoteChannelText = !remoteApproval ? "\u6B63\u5728\u8BFB\u53D6\u2026" : remoteApproval.connected ? "\u684C\u9762\u5BA1\u6279\u901A\u9053\u5DF2\u8FDE\u63A5" : remoteApproval.bridgeConfigured ? "\u684C\u9762\u5BA1\u6279\u901A\u9053\u672A\u8FDE\u63A5\uFF0C\u91CD\u542F\u7535\u8111\u7AEF Codex \u540E\u751F\u6548" : "\u684C\u9762\u5BA1\u6279\u6865\u63A5\u5C1A\u672A\u5B89\u88C5";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "\u5FEB\u901F\u6A21\u5F0F\uFF08Fast\uFF09", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u5168\u5C40\u9ED8\u8BA4\u901F\u5EA6" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-meta", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": fastState, children: fastText }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: fastError ? "\u8BFB\u53D6\u5931\u8D25" : "\u5168\u5C40\u9ED8\u8BA4\u53EA\u8BFB\u5448\u73B0\uFF1B\u4F1A\u8BDD\u7EA7 Fast \u5728\u4F1A\u8BDD\u5185\u5207\u6362\u3002" })
      ] }),
      fastError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: fastError }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "\u5BB9\u91CF\u91CD\u8BD5", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-setting-row", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-setting-text", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u6A21\u578B\u7E41\u5FD9\u81EA\u52A8\u91CD\u8BD5" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMetaLine, children: "\u6301\u7EED\u7B49\u5F85\u5BB9\u91CF\u6062\u590D\uFF0C\u53EF\u968F\u65F6\u505C\u6B62" }),
          capacity && capacity.pendingRetries ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: styles.rowMetaLine, children: [
            capacity.pendingRetries,
            " \u4E2A\u4F1A\u8BDD\u6B63\u5728\u7B49\u5F85\u91CD\u8BD5"
          ] }) : null
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            type: "checkbox",
            role: "switch",
            className: "cmc-overview-switch",
            "aria-label": "\u6A21\u578B\u7E41\u5FD9\u81EA\u52A8\u91CD\u8BD5",
            checked: capacity?.enabled === true,
            disabled: !capacity || capacityBusy,
            onChange: (event) => void onCapacityChange(event.currentTarget.checked)
          }
        )
      ] }),
      capacityError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: capacityError }) : null,
      !capacity && !capacityError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u6B63\u5728\u8BFB\u53D6\u2026" }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "\u5BA1\u6279\u6458\u8981", children: [
      approvalSummary ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: approvalSummary.approvalLabel || "\u5BA1\u6279\u7B56\u7565" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-meta", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": approvalRiskState(approvalSummary.approvalRisk), children: approvalRiskText(approvalSummary.approvalRisk) }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: [approvalSummary.sandboxLabel, approvalSummary.networkAccess ? "\u7F51\u7EDC\u8BBF\u95EE\u5DF2\u5141\u8BB8" : "\u7F51\u7EDC\u8BBF\u95EE\u53D7\u9650"].filter(Boolean).join(" \xB7 ") })
        ] }),
        approvalSummary.summary ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: approvalSummary.summary }) : null,
        approvalSummary.recommendation ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: approvalSummary.recommendation }) : null
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: approvalSummaryError ? "\u8BFB\u53D6\u5931\u8D25" : "\u6B63\u5728\u8BFB\u53D6\u2026" }),
      approvalSummaryError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: approvalSummaryError }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "\u8FDC\u7A0B\u5BA1\u6279", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u81EA\u52A8\u5904\u7406\u684C\u9762\u5BA1\u6279" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-meta", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": remoteApproval?.desktopAutoApprove ? "completed" : "idle", children: remoteApproval ? remoteApproval.desktopAutoApprove ? "\u5DF2\u5F00\u542F" : "\u5DF2\u5173\u95ED" : "\u8BFB\u53D6\u4E2D" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: remoteChannelText })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u53EA\u8BFB\u5448\u73B0\uFF1B\u4FEE\u6539\u8BF7\u5728\u5B89\u5353\u6216\u672C\u5730\u63A7\u5236\u53F0\u7BA1\u7406\u5458\u8BBE\u7F6E\u4E2D\u8FDB\u884C\u3002" }),
      remoteApprovalError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: remoteApprovalError }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(SettingsSection, { title: "Harness \u8BBF\u95EE", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u516C\u7F51\u52A9\u624B\u8BBF\u95EE" }),
      harnessAccess ? harnessAccess.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-access-list", children: harnessAccess.map((row) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-access-row", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-access-name", children: row.name }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": row.enabled ? "completed" : "idle", children: row.enabled ? "\u5DF2\u5141\u8BB8" : "\u672A\u5141\u8BB8" })
      ] }, row.agent)) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u6682\u65E0\u6570\u636E" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: harnessAccessError ? "\u8BFB\u53D6\u5931\u8D25" : "\u6B63\u5728\u8BFB\u53D6\u2026" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: "\u53EA\u8BFB\u5448\u73B0\uFF1B\u516C\u7F51\u8BBF\u95EE\u5F00\u5173\u4E0D\u5728\u6B64\u9875\u4FEE\u6539\u3002" }),
      harnessAccessError ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", role: "alert", style: { color: "var(--dsw-alias-state-error-primary, #d1242f)" }, children: harnessAccessError }) : null
    ] })
  ] });
}
function OverviewPanel(props) {
  const active = props?.active !== false;
  const [summary, setSummary] = React.useState(null);
  const [health, setHealth] = React.useState([]);
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const load = React.useCallback(async () => {
    setLoading(true);
    setError("");
    const [stateResult, healthResult] = await Promise.allSettled([
      overviewGet("state"),
      overviewGet("harnesses/health")
    ]);
    if (stateResult.status === "fulfilled") setSummary(normalizeState(stateResult.value));
    if (healthResult.status === "fulfilled") setHealth(normalizeHealth(healthResult.value));
    const failed = [stateResult, healthResult].find((r) => r.status === "rejected");
    if (failed) setError(errorText(failed.reason));
    setLoading(false);
  }, []);
  React.useEffect(() => {
    if (active) void load();
  }, [active, load]);
  const okCount = health.filter((row) => statusTone(row.status || row.detail) === "ok").length;
  const topSummary = health.length ? `${okCount}/${health.length} \u5065\u5EB7` : !summary ? "\u6B63\u5728\u8BFB\u53D6\u2026" : "";
  const gatewayStateKey = summary?.gatewayText ? "completed" : "idle";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.shell, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", { style: styles.topBar, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "\u7BA1\u7406\u603B\u89C8" }),
      topSummary ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-top-summary", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: topSummary }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          style: styles.iconButton,
          "aria-label": "\u5237\u65B0\u7BA1\u7406\u603B\u89C8",
          title: "\u5237\u65B0\u7BA1\u7406\u603B\u89C8",
          disabled: loading,
          onClick: () => {
            setRefreshKey((value) => value + 1);
            void load();
          },
          children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(OverviewRefreshIcon, {})
        }
      )
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.scroll, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-overview-work-card", "aria-label": "\u8FDE\u63A5", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: "\u7F51\u5173" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-meta", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": gatewayStateKey, children: summary ? summary.gatewayText ? "\u5DF2\u8FDE\u63A5" : "\u672A\u8BFB\u53D6" : "\u8BFB\u53D6\u4E2D" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: summary ? summary.gatewayText || "\u2014" : "\u6B63\u5728\u8BFB\u53D6\u2026" })
        ] }),
        summary?.version ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-overview-work-note", children: [
          "\u7248\u672C ",
          summary.version
        ] }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "Harness \u5065\u5EB7" }),
      health.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-overview-work-list", children: health.map((row) => {
        const statusText = row.status || row.detail || "\u2014";
        const note = row.detail && row.detail !== statusText ? row.detail : null;
        return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-overview-work-card", "aria-label": `Harness \u5065\u5EB7 ${row.name}`, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: row.name }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-meta", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-state", "data-state": workStateKey(statusText), children: statusText }) }),
          note ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: note }) : null
        ] }, row.id || row.name);
      }) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.note, children: summary ? "\u6682\u65E0\u5065\u5EB7\u6570\u636E" : "\u6B63\u5728\u8BFB\u53D6\u2026" }),
      summary ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "\u6458\u8981" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-overview-work-card", "aria-label": "\u6458\u8981", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-title", children: summary.model || "\u672C\u5730\u63A7\u5236\u53F0" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-meta", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-progress", children: `${summary.modelsEnabled}/${summary.modelsTotal} \u542F\u7528` }) }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-overview-work-note", children: [`\u4F9B\u5E94\u5546 ${summary.providersCount}`, `\u8D26\u6237 ${summary.accountsCount}`, summary.memoryMB ? `\u5185\u5B58 ${summary.memoryMB} MB` : "\u5185\u5B58 \u2014", summary.catalogSource ? `\u76EE\u5F55 ${summary.catalogSource}` : ""].filter(Boolean).join(" \xB7 ") })
        ] })
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "\u7F51\u5173\u8BBE\u7F6E" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(AgentInstructionsPanel, { active }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(GatewaySettingsPanel, { active, refreshKey }),
      error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.error, margin: 0 }, role: "alert", children: error }) : null
    ] })
  ] });
}
function OverviewRightBody(props) {
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "div",
    {
      className: "cmc-overview-right",
      style: styles.rightShell,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: OVERVIEW_PANEL_CSS }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(OverviewPanel, { active: tabActive })
      ]
    }
  );
}
function OverviewRightTabTitle() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: OVERVIEW_TAB_TITLE });
}
var OverviewTabTitle = OverviewRightTabTitle;
function overviewTabDefinition() {
  return { id: OVERVIEW_TAB_ID, kind: OVERVIEW_TAB_KIND, priority: "extension", title: () => OVERVIEW_TAB_TITLE };
}
function openOverviewTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    ctx.sidebarRight.openTab(OVERVIEW_TAB_KIND);
    return true;
  } catch (error) {
    console.error("[cmc-overview] \u6253\u5F00\u7BA1\u7406\u603B\u89C8\u5931\u8D25\uFF1A", error);
    return false;
  }
}
function openOverviewRightPanel() {
  try {
    window.dispatchEvent(new CustomEvent(OVERVIEW_OPEN_RIGHT_EVENT));
  } catch {
  }
}
function OverviewTrigger() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.trigger, title: "\u7BA1\u7406\u603B\u89C8", "aria-label": "\u7BA1\u7406\u603B\u89C8", onClick: () => openOverviewRightPanel(), children: "\u7BA1\u7406\u603B\u89C8" });
}
function effectOrRun(ctx, fn, label) {
  if (typeof ctx.effect === "function") ctx.effect(fn, label);
  else fn();
}
function apply(ctx) {
  try {
    ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
      name: "sidebar.footer.action",
      id: "cmc-overview",
      order: 20,
      inject: () => ({})
    }, OverviewTrigger));
  } catch (error) {
    console.error("[cmc-overview] \u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(overviewTabDefinition()), "overview: right tab type");
  } catch (error) {
    console.error("[cmc-overview] \u53F3\u4FA7\u9875\u7B7E\u7C7B\u578B\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: OVERVIEW_TAB_ID
    }, OverviewRightBody));
  } catch (error) {
    console.error("[cmc-overview] \u53F3\u4FA7\u9762\u677F\u6B63\u6587\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
      name: "sidebar.right.pane.tab.title",
      key: OVERVIEW_TAB_ID
    }, OverviewRightTabTitle));
  } catch (error) {
    console.error("[cmc-overview] \u53F3\u4FA7\u9762\u677F\u6807\u9898\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onOpenRight = (event) => {
        void event;
        openOverviewTab(ctx);
      };
      const onOpenPanel = (event) => {
        const raw = event.detail;
        if (raw?.kind === OVERVIEW_PANEL_KIND) {
          openOverviewRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(OVERVIEW_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel([OVERVIEW_PANEL_KIND], onOpenPanel);
        return () => {
          window.removeEventListener(OVERVIEW_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, "overview: open relay");
    }
  } catch (error) {
    console.error("[cmc-overview] \u53F3\u4FA7\u9762\u677F\u5165\u53E3\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
}
var inject = ["slots", "sidebarRight", "sidebarRightTabs"];
var __cmcOverview = {
  overviewGet,
  gatewaySettingsApi,
  agentInstructionTarget,
  normalizeState,
  normalizeHealth,
  normalizeAgentInstructions,
  normalizeFast,
  normalizeCapacityRetry,
  normalizeApprovalSummary,
  normalizeRemoteApproval,
  normalizeHarnessAccess,
  errorText,
  OverviewPanel,
  OverviewTrigger,
  SettingsSection,
  GatewaySettingsPanel,
  AgentInstructionsPanel,
  OverviewRightBody,
  OverviewRightTabTitle,
  OverviewTabTitle,
  overviewTabDefinition,
  openOverviewTab,
  openOverviewRightPanel,
  statusTone,
  chipTone,
  workStateKey,
  approvalRiskText,
  approvalRiskState,
  OverviewRefreshIcon,
  OVERVIEW_TAB_ID,
  OVERVIEW_TAB_KIND,
  OVERVIEW_TAB_TITLE,
  OVERVIEW_OPEN_RIGHT_EVENT,
  OVERVIEW_PANEL_CSS,
  styles,
  AGENT_INSTRUCTION_AGENTS,
  SETTINGS_FAST_TARGET,
  SETTINGS_CAPACITY_RETRY_TARGET,
  SETTINGS_APPROVAL_SUMMARY_TARGET,
  SETTINGS_REMOTE_APPROVAL_TARGET,
  SETTINGS_HARNESS_ACCESS_TARGET
};

		return module.exports;
	}
});
