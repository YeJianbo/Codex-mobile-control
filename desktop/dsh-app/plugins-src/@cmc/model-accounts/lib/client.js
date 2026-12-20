// @cmc/model-accounts — built from plugins-src/@cmc/model-accounts/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/model-accounts",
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

// plugins-src/@cmc/model-accounts/src/client.tsx
var client_exports = {};
__export(client_exports, {
  ModelAccountsPanel: () => ModelAccountsPanel,
  ModelAccountsRightBody: () => ModelAccountsRightBody,
  ModelAccountsTabTitle: () => ModelAccountsTabTitle,
  ModelAccountsTrigger: () => ModelAccountsTrigger,
  __cmcModelAccounts: () => __cmcModelAccounts,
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

// plugins-src/@cmc/model-accounts/src/client.tsx
var React = __toESM(require("react"), 1);
var import_jsx_runtime = require("react/jsx-runtime");
var REQUEST_TIMEOUT_MS = 35e3;
var str = (v) => typeof v === "string" ? v : "";
var MODEL_ACCOUNTS_TAB_ID = "@cmc/model-accounts/right";
var MODEL_ACCOUNTS_TAB_KIND = "cmcModelAccounts";
var MODEL_ACCOUNTS_TAB_TITLE = "\u6A21\u578B\u8D26\u6237";
var MODEL_ACCOUNTS_OPEN_RIGHT_EVENT = "cmc-model-accounts:open-right";
var MODEL_ACCOUNTS_PANEL_KIND = "models";
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u6A21\u578B\u8D26\u6237\u6682\u65F6\u8BFB\u4E0D\u5230\uFF1B\u5355\u804A\u4E0D\u53D7\u5F71\u54CD";
  }
  return message ? message.slice(0, 200) : "\u8BF7\u6C42\u5931\u8D25";
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("\u8BF7\u6C42\u8D85\u65F6\uFF0C\u7ED3\u679C\u5F85\u786E\u8BA4\uFF0C\u8BF7\u5148\u5237\u65B0\u67E5\u770B\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function accountsApi(method, path, body) {
  const full = "/api/console-management/" + path;
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    const pending = body === void 0 ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, REQUEST_TIMEOUT_MS);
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
async function accountsGet(path) {
  return accountsApi("GET", path);
}
function normalizeAccounts(payload) {
  const rows = Array.isArray(payload?.accounts) ? payload.accounts : [];
  return rows.map((row) => ({
    app: str(row?.app || row?.id),
    name: str(row?.name || row?.label || row?.app || row?.id) || "\u8D26\u6237",
    installed: row?.installed !== false,
    configured: row?.configured === true,
    provider: str(row?.provider || row?.providerId || ""),
    baseUrl: str(row?.baseUrl || row?.baseURL || row?.endpoint || ""),
    model: str(row?.model || row?.modelId || ""),
    apiMode: str(row?.apiMode || row?.api || ""),
    hasKey: row?.hasKey === true,
    error: str(row?.error || ""),
    providerChoices: (Array.isArray(row?.providerChoices) ? row.providerChoices : []).map((c) => typeof c === "string" ? { id: c, name: c } : { id: str(c?.id || ""), name: str(c?.name || c?.id || "") }).filter((c) => c.id),
    modelChoices: (Array.isArray(row?.modelChoices) ? row.modelChoices : []).map((m) => str(m)).filter(Boolean)
  }));
}
function normalizeOauth(payload) {
  return {
    state: str(payload?.state || "idle"),
    verificationUrl: str(payload?.verificationUrl || ""),
    userCode: str(payload?.userCode || ""),
    message: str(payload?.message || "")
  };
}
function normalizeModels(payload) {
  const rows = Array.isArray(payload?.models) ? payload.models : [];
  return rows.map((m) => typeof m === "string" ? m : str(m?.id || m?.model || "")).filter(Boolean);
}
var HERMES_PROVIDERS = ["openrouter", "openai-api", "openai-codex", "deepseek", "anthropic", "custom"];
var DEEPSEEK_API_MODES = ["anthropic-messages", "openai-responses", "openai-completions"];
var HERMES_API_MODES = ["anthropic_messages", "codex_responses", "chat_completions"];
function accountStatusTone(row) {
  if (row.error) return "error";
  if (!row.installed) return "error";
  return row.configured ? "ok" : "warn";
}
function workStateKey(row) {
  const tone = accountStatusTone(row);
  if (tone === "ok") return "completed";
  if (tone === "warn") return "waiting_approval";
  if (tone === "error") return "failed";
  return "idle";
}
function ModelAccountsRefreshIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" })
  ] });
}
function groupAccountsByApp(rows) {
  const groups = [];
  const byApp = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const app = row.app || "\u672A\u77E5";
    let group = byApp.get(app);
    if (!group) {
      group = { app, rows: [] };
      byApp.set(app, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
}
function statusTextOf(row) {
  return row.installed ? row.configured ? "\u5DF2\u914D\u7F6E" : "\u672A\u914D\u7F6E" : "\u672A\u5B89\u88C5";
}
var MODEL_ACCOUNTS_PANEL_CSS = `
.cmc-model-accounts-right { container-type: inline-size; container-name: cmc-model-accounts-right; }
.cmc-model-accounts-right button, .cmc-model-accounts-right input, .cmc-model-accounts-right select { min-height: 24px; }
.cmc-model-accounts-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-model-accounts-right [hidden] { display: none !important; }
.cmc-model-accounts-right .cmc-model-accounts-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-model-accounts-right .cmc-model-accounts-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; box-sizing: border-box; min-width: 0; box-shadow: none; }
.cmc-model-accounts-right .cmc-model-accounts-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-model-accounts-right .cmc-model-accounts-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-model-accounts-right .cmc-model-accounts-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-model-accounts-right .cmc-model-accounts-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-model-accounts-right .cmc-model-accounts-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="running"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="starting"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="queued"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="pending"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="running"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="completed"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="completed"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="settled"]::before { content: "\u2713"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_approval"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_approval"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="failed"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="error"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="failed"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="error"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="timeout"]::before { content: "\xD7"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="interrupted"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="cancelled"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="canceled"]::before { content: "\u25A0"; }
.cmc-model-accounts-right .cmc-model-accounts-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-fields { display: flex; flex-direction: column; gap: 8px; min-width: 0; margin-top: 8px; }
@container cmc-model-accounts-right (min-width: 640px) {
  .cmc-model-accounts-right .cmc-model-accounts-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; }
}
@container cmc-model-accounts-right (max-width: 480px) {
  .cmc-model-accounts-right .cmc-model-accounts-top-summary { display: none !important; }
  .cmc-model-accounts-right .cmc-model-accounts-work-card { padding: 10px 12px; }
}
@container cmc-model-accounts-right (min-width: 720px) {
  .cmc-model-accounts-right .cmc-model-accounts-work-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; align-items: start; }
}
@media (forced-colors: active) {
  .cmc-model-accounts-right .cmc-model-accounts-work-card, .cmc-model-accounts-right .cmc-model-accounts-state { border: 1px solid CanvasText; }
  .cmc-model-accounts-right :focus-visible { outline-color: Highlight; }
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
  input: {
    boxSizing: "border-box",
    margin: "4px 0 8px",
    padding: "4px 8px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    minWidth: 0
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
function ModelAccountsPanel(props) {
  const active = props?.active !== false;
  const [accounts, setAccounts] = React.useState([]);
  const [editable, setEditable] = React.useState([]);
  const [oauth, setOauth] = React.useState(normalizeOauth(null));
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState("");
  const [app, setApp] = React.useState("deepseek");
  const [provider, setProvider] = React.useState("deepseek-official");
  const [baseUrl, setBaseUrl] = React.useState("");
  const [model, setModel] = React.useState("");
  const [apiMode, setApiMode] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [fetchedModels, setFetchedModels] = React.useState([]);
  const [expandedApp, setExpandedApp] = React.useState("deepseek");
  const applyEditable = React.useCallback((rows) => {
    setEditable(rows);
    const first = rows.find((r) => r.app === app) || rows[0];
    if (first) {
      setProvider(first.provider || (first.app === "hermes" ? "openrouter" : "deepseek-official"));
      setBaseUrl(first.baseUrl);
      setModel(first.model);
      setApiMode(first.apiMode);
    }
  }, [app]);
  const load = React.useCallback(async (refresh = false) => {
    setError("");
    const [all, edit, oauthResult] = await Promise.allSettled([
      accountsGet("model-accounts"),
      accountsGet("model-accounts?editable=1" + (refresh ? "&refresh=1" : "")),
      accountsGet("model-accounts/oauth")
    ]);
    if (all.status === "fulfilled") setAccounts(normalizeAccounts(all.value));
    if (edit.status === "fulfilled") applyEditable(normalizeAccounts(edit.value));
    if (oauthResult.status === "fulfilled") setOauth(normalizeOauth(oauthResult.value));
    const failed = [all, edit, oauthResult].find((r) => r.status === "rejected");
    if (failed) setError(errorText(failed.reason));
  }, [applyEditable]);
  React.useEffect(() => {
    if (active) void load(false);
  }, [active, load]);
  React.useEffect(() => {
    if (!active || oauth.state !== "waiting") return void 0;
    const timer = setInterval(() => {
      if (!document.hidden) void load(false);
    }, 5e3);
    return () => clearInterval(timer);
  }, [active, oauth.state, load]);
  const formBody = React.useCallback(() => ({
    app,
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    ...apiKey ? { apiKey } : {},
    provider,
    ...apiMode ? { apiMode } : {}
  }), [app, baseUrl, model, apiKey, provider, apiMode]);
  const runAction = async (key, path) => {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const result = await accountsApi("POST", path, path === "model-accounts/oauth/start" || path === "model-accounts/oauth/cancel" ? {} : formBody());
      if (path === "model-accounts/models") {
        const ids = normalizeModels(result);
        setFetchedModels(ids);
        setNotice(ids.length ? `\u5DF2\u83B7\u53D6 ${ids.length} \u4E2A\u6A21\u578B` : "\u670D\u52A1\u672A\u8FD4\u56DE\u6A21\u578B\u5217\u8868");
      } else if (path.startsWith("model-accounts/oauth")) {
        setOauth(normalizeOauth(result));
        setNotice(path.endsWith("/start") ? "\u6388\u6743\u5DF2\u53D1\u8D77" : "\u6388\u6743\u5DF2\u53D6\u6D88");
      } else {
        setNotice(path === "model-accounts/save" ? "\u5DF2\u4FDD\u5B58" : "\u6D4B\u8BD5\u901A\u8FC7");
        await load(true);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };
  const currentEditable = editable.find((r) => r.app === app);
  const providerChoices = app === "hermes" ? HERMES_PROVIDERS.map((id) => ({ id, name: id })) : currentEditable?.providerChoices?.length ? currentEditable.providerChoices : [{ id: "deepseek-official", name: "deepseek-official" }];
  const apiModes = app === "hermes" ? HERMES_API_MODES : DEEPSEEK_API_MODES;
  const modelChoices = fetchedModels.length ? fetchedModels : currentEditable?.modelChoices || [];
  const pickEditable = (nextApp) => {
    setApp(nextApp);
    setFetchedModels([]);
    const row = editable.find((r) => r.app === nextApp);
    if (row) {
      setProvider(row.provider || (nextApp === "hermes" ? "openrouter" : "deepseek-official"));
      setBaseUrl(row.baseUrl);
      setModel(row.model);
      setApiMode(row.apiMode);
    }
  };
  const toggleChannel = (nextApp) => {
    if (expandedApp === nextApp) {
      setExpandedApp("");
      return;
    }
    pickEditable(nextApp);
    setExpandedApp(nextApp);
  };
  const settingsOpen = expandedApp !== "";
  const oauthText = oauth.state === "waiting" ? `\u7B49\u5F85\u6388\u6743\uFF1A${oauth.userCode || ""}\uFF08${oauth.verificationUrl}\uFF09` : oauth.message || `\u72B6\u6001\uFF1A${oauth.state}`;
  const accountGroups = groupAccountsByApp(accounts);
  const topSummary = editable.length ? `${editable.filter((row) => row.configured).length}/${editable.length} \u5DF2\u914D\u7F6E` : accounts.length ? `${accounts.length} \u4E2A\u8D26\u6237` : "";
  const renderSettingsFields = (withAssistantSelect) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-model-accounts-fields", children: [
    withAssistantSelect ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-app", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "\u52A9\u624B" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", { id: "cmc-mc-app", style: { ...styles.input, width: "100%" }, value: app, onChange: (e) => {
        pickEditable(e.target.value);
        setExpandedApp(e.target.value);
      }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "deepseek", children: "DeepSeek Harness" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "hermes", children: "Hermes" })
      ] })
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-provider", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "\u4F9B\u5E94\u5546" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("select", { id: "cmc-mc-provider", style: { ...styles.input, width: "100%" }, value: provider, onChange: (e) => setProvider(e.target.value), children: providerChoices.map((c) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: c.id, children: c.name }, c.id)) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-baseurl", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "\u670D\u52A1\u5730\u5740" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { id: "cmc-mc-baseurl", style: { ...styles.input, width: "100%" }, value: baseUrl, onChange: (e) => setBaseUrl(e.target.value), placeholder: "https://\u2026" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-model", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "\u6A21\u578B" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { id: "cmc-mc-model", style: { ...styles.input, width: "100%" }, value: model, onChange: (e) => setModel(e.target.value), placeholder: "\u6A21\u578B ID", list: "cmc-model-choices" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("datalist", { id: "cmc-model-choices", children: modelChoices.map((m) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: m }, m)) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-apimode", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "\u63A5\u53E3\u534F\u8BAE" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", { id: "cmc-mc-apimode", style: { ...styles.input, width: "100%" }, value: apiMode, onChange: (e) => setApiMode(e.target.value), children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "", children: "\u81EA\u52A8\uFF08\u6309\u4F9B\u5E94\u5546\u9ED8\u8BA4\uFF09" }),
        apiModes.map((m) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: m, children: m }, m))
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { htmlFor: "cmc-mc-apikey", style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "API Key" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { id: "cmc-mc-apikey", type: "password", style: { ...styles.input, width: "100%" }, value: apiKey, onChange: (e) => setApiKey(e.target.value), placeholder: currentEditable?.hasKey ? "\u5DF2\u914D\u7F6E\uFF1B\u66F4\u6362\u65F6\u586B\u5199\u65B0 Key" : "\u586B\u5199 API Key", autoComplete: "off" })
    ] })
  ] });
  const renderSettingsActions = () => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, disabled: !!busy, onClick: () => void runAction("save", "model-accounts/save"), children: "\u4FDD\u5B58" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void runAction("test", "model-accounts/test"), children: "\u6D4B\u8BD5\u8FDE\u63A5" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy, onClick: () => void runAction("models", "model-accounts/models"), children: "\u83B7\u53D6\u6A21\u578B" })
  ] });
  const renderWorkHead = (row) => {
    const progress = [row.app, row.provider, row.model].filter(Boolean).join(" \xB7 ");
    const note = row.error || [row.baseUrl, row.hasKey ? "\u5DF2\u914D\u7F6E API Key" : "", row.apiMode].filter(Boolean).join(" \xB7 ");
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-model-accounts-work-title", children: row.name }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-model-accounts-work-meta", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-model-accounts-state", "data-state": workStateKey(row), children: statusTextOf(row) }),
        progress ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-model-accounts-work-progress", children: progress }) : null
      ] }),
      note ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-model-accounts-work-note", children: note }) : null
    ] });
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.shell, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", { style: styles.topBar, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "\u6A21\u578B\u8D26\u6237" }),
      topSummary ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-model-accounts-top-summary", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: topSummary }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          style: styles.iconButton,
          "aria-label": "\u5237\u65B0\u6A21\u578B\u8D26\u6237",
          title: "\u5237\u65B0\u6A21\u578B\u8D26\u6237",
          disabled: !!busy,
          onClick: () => void load(true),
          children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ModelAccountsRefreshIcon, {})
        }
      )
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.scroll, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "\u53EF\u7F16\u8F91\u6E20\u9053\uFF08DeepSeek / Hermes\uFF09" }),
      editable.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-model-accounts-work-list", children: editable.map((row) => {
        const selected = expandedApp === row.app;
        const statusText = statusTextOf(row);
        return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "article",
          {
            className: `cmc-model-accounts-work-card${selected ? " is-selected" : ""}`,
            "aria-label": row.name,
            children: [
              renderWorkHead(row),
              selected ? renderSettingsFields(false) : null,
              /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginTop: "6px" }, children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                  "button",
                  {
                    type: "button",
                    style: { ...styles.smallButton, fontWeight: 600 },
                    "aria-expanded": selected ? "true" : "false",
                    "aria-label": `${row.name}\uFF0C${statusText}\uFF0C${selected ? "\u6536\u8D77\u8BBE\u7F6E" : "\u5C55\u5F00\u8BBE\u7F6E"}`,
                    onClick: () => toggleChannel(row.app),
                    children: selected ? "\u6536\u8D77\u8BBE\u7F6E" : "\u5C55\u5F00\u8BBE\u7F6E"
                  }
                ),
                selected ? renderSettingsActions() : null
              ] })
            ]
          },
          row.app
        );
      }) }) : settingsOpen ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-model-accounts-work-card is-selected", "aria-label": app === "hermes" ? "Hermes" : "DeepSeek Harness", children: [
        renderWorkHead({
          app,
          name: app === "hermes" ? "Hermes" : "DeepSeek Harness",
          installed: true,
          configured: currentEditable?.configured === true,
          provider: "",
          baseUrl: "",
          model: "",
          apiMode: "",
          hasKey: currentEditable?.hasKey === true,
          error: "",
          providerChoices: [],
          modelChoices: []
        }),
        renderSettingsFields(true),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginTop: "6px" }, children: renderSettingsActions() })
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u53EF\u7F16\u8F91\u6E20\u9053" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "OpenAI \u6388\u6743\uFF08Hermes\uFF09" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, role: "status", children: oauthText }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginTop: "6px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: { ...styles.smallButton, fontWeight: 600 }, disabled: !!busy || oauth.state === "waiting", onClick: () => void runAction("oauth-start", "model-accounts/oauth/start"), children: "\u5F00\u59CB\u6388\u6743" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!busy || oauth.state !== "waiting", onClick: () => void runAction("oauth-cancel", "model-accounts/oauth/cancel"), children: "\u53D6\u6D88\u6388\u6743" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "\u5168\u90E8\u8D26\u6237" }),
      accounts.length ? accountGroups.map((group) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: `${group.app}\uFF08${group.rows.length}\uFF09` }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-model-accounts-work-list", children: group.rows.map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("article", { className: "cmc-model-accounts-work-card", "aria-label": row.name, children: renderWorkHead(row) }, `${row.app}-${row.name}-${i}`)) })
      ] }, group.app)) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u8D26\u6237" }),
      notice ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.note, margin: 0 }, role: "status", children: notice }) : null,
      error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.error, margin: 0 }, role: "alert", children: error }) : null
    ] })
  ] });
}
function ModelAccountsRightBody(props) {
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "div",
    {
      className: "cmc-model-accounts-right",
      style: styles.rightShell,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: MODEL_ACCOUNTS_PANEL_CSS }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ModelAccountsPanel, { active: tabActive })
      ]
    }
  );
}
function ModelAccountsRightTabTitle() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: MODEL_ACCOUNTS_TAB_TITLE });
}
var ModelAccountsTabTitle = ModelAccountsRightTabTitle;
function modelAccountsTabDefinition() {
  return { id: MODEL_ACCOUNTS_TAB_ID, kind: MODEL_ACCOUNTS_TAB_KIND, priority: "extension", title: () => MODEL_ACCOUNTS_TAB_TITLE };
}
function openModelAccountsTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    ctx.sidebarRight.openTab(MODEL_ACCOUNTS_TAB_KIND);
    return true;
  } catch (error) {
    console.error("[cmc-model-accounts] \u6253\u5F00\u6A21\u578B\u8D26\u6237\u5931\u8D25\uFF1A", error);
    return false;
  }
}
function openModelAccountsRightPanel() {
  try {
    window.dispatchEvent(new CustomEvent(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT));
  } catch {
  }
}
function ModelAccountsTrigger() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.trigger, title: "\u6A21\u578B\u8D26\u6237", "aria-label": "\u6A21\u578B\u8D26\u6237", onClick: () => openModelAccountsRightPanel(), children: "\u6A21\u578B\u8D26\u6237" });
}
function effectOrRun(ctx, fn, label) {
  if (typeof ctx.effect === "function") ctx.effect(fn, label);
  else fn();
}
function apply(ctx) {
  try {
    ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
      name: "sidebar.footer.action",
      id: "cmc-model-accounts",
      order: 50,
      inject: () => ({})
    }, ModelAccountsTrigger));
  } catch (error) {
    console.error("[cmc-model-accounts] \u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(modelAccountsTabDefinition()), "model-accounts: right tab type");
  } catch (error) {
    console.error("[cmc-model-accounts] \u53F3\u4FA7\u9875\u7B7E\u7C7B\u578B\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: MODEL_ACCOUNTS_TAB_ID
    }, ModelAccountsRightBody));
  } catch (error) {
    console.error("[cmc-model-accounts] \u53F3\u4FA7\u9762\u677F\u6B63\u6587\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
      name: "sidebar.right.pane.tab.title",
      key: MODEL_ACCOUNTS_TAB_ID
    }, ModelAccountsRightTabTitle));
  } catch (error) {
    console.error("[cmc-model-accounts] \u53F3\u4FA7\u9762\u677F\u6807\u9898\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onOpenRight = (event) => {
        void event;
        openModelAccountsTab(ctx);
      };
      const onOpenPanel = (event) => {
        const raw = event.detail;
        if (raw?.kind === MODEL_ACCOUNTS_PANEL_KIND) {
          openModelAccountsRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel([MODEL_ACCOUNTS_PANEL_KIND], onOpenPanel);
        return () => {
          window.removeEventListener(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, "model-accounts: open relay");
    }
  } catch (error) {
    console.error("[cmc-model-accounts] \u53F3\u4FA7\u9762\u677F\u5165\u53E3\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
}
var inject = ["slots", "sidebarRight", "sidebarRightTabs"];
var __cmcModelAccounts = {
  accountsGet,
  accountsApi,
  normalizeAccounts,
  normalizeOauth,
  normalizeModels,
  errorText,
  ModelAccountsPanel,
  ModelAccountsTrigger,
  ModelAccountsRightBody,
  ModelAccountsRightTabTitle,
  ModelAccountsTabTitle,
  modelAccountsTabDefinition,
  openModelAccountsTab,
  openModelAccountsRightPanel,
  accountStatusTone,
  workStateKey,
  groupAccountsByApp,
  statusTextOf,
  ModelAccountsRefreshIcon,
  MODEL_ACCOUNTS_TAB_ID,
  MODEL_ACCOUNTS_TAB_KIND,
  MODEL_ACCOUNTS_TAB_TITLE,
  MODEL_ACCOUNTS_OPEN_RIGHT_EVENT,
  MODEL_ACCOUNTS_PANEL_CSS,
  styles
};

		return module.exports;
	}
});
