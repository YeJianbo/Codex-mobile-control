// @cmc/huddle — built from plugins-src/@cmc/huddle/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/huddle",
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

// plugins-src/@cmc/huddle/src/client.tsx
var client_exports = {};
__export(client_exports, {
  HuddlePanel: () => HuddlePanel,
  __cmcHuddle: () => __cmcHuddle,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);

// plugins-src/@cmc/huddle/src/shared.ts
var MAX_PANELS = 4;
var EVENTS_PAGE = 50;
var REQUEST_TIMEOUT_MS = 1e4;
var MESSAGE_MAX = 8e3;
var str = (v) => typeof v === "string" ? v : "";
var num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
var bool = (v) => v === true;
function finiteNonNegative(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : void 0;
}
var AGENT_STATUS_LABELS = {
  idle: "\u5F85\u547D",
  running: "\u6267\u884C\u4E2D",
  waiting_approval: "\u7B49\u5F85\u786E\u8BA4",
  waiting_lease: "\u7B49\u5F85\u79DF\u7EA6",
  error: "\u9519\u8BEF",
  starting: "\u542F\u52A8\u4E2D",
  waiting: "\u7B49\u5F85\u4E2D",
  queued: "\u7B49\u5F85\u4E2D",
  pending: "\u7B49\u5F85\u4E2D",
  failed: "\u5931\u8D25",
  interrupted: "\u5DF2\u505C\u6B62",
  cancelled: "\u5DF2\u505C\u6B62",
  canceled: "\u5DF2\u505C\u6B62",
  timeout: "\u8D85\u65F6"
};
var GROUP_STATUS_LABELS = {
  idle: "\u5F85\u547D",
  running: "\u6267\u884C\u4E2D",
  waiting_approval: "\u7B49\u5F85\u786E\u8BA4",
  waiting_lease: "\u7B49\u5F85\u79DF\u7EA6",
  error: "\u9519\u8BEF",
  completed: "\u5DF2\u5B8C\u6210",
  settled: "\u5DF2\u5B8C\u6210"
};
function statusLabel(status) {
  return AGENT_STATUS_LABELS[status] || GROUP_STATUS_LABELS[status] || status || "\u72B6\u6001\u672A\u77E5";
}
function kindLabel(kind) {
  if (kind === "workflow") return "\u5DE5\u4F5C\u6D41";
  if (kind === "batch") return "\u6279\u6B21";
  if (kind === "huddle") return "Huddle";
  return kind || "\u7EC4";
}
var WAITING_REASON_LABELS = {
  waiting_lease: "\u7B49\u5F85\u79DF\u7EA6",
  waiting_dependency: "\u7B49\u5F85\u4F9D\u8D56",
  waiting_approval: "\u7B49\u5F85\u786E\u8BA4",
  queued: "\u6392\u961F\u4E2D"
};
function waitingReasonLabel(reason) {
  return WAITING_REASON_LABELS[reason] || reason || "";
}
var TERMINAL_STATE_LABELS = {
  completed: "\u5DF2\u5B8C\u6210",
  failed: "\u5931\u8D25",
  interrupted: "\u5DF2\u4E2D\u65AD",
  skipped: "\u5DF2\u8DF3\u8FC7"
};
function terminalStateLabel(state) {
  return TERMINAL_STATE_LABELS[state] || state || "";
}
var AGENT_ACTION_LABELS = {
  steer: "\u5F15\u5BFC",
  pause: "\u6682\u505C",
  resume: "\u6062\u590D",
  retry: "\u91CD\u8BD5",
  cancel: "\u53D6\u6D88"
};
function agentActionLabel(action) {
  return AGENT_ACTION_LABELS[action] || action;
}
function eventKindLabel(kind) {
  if (kind === "handoff") return "\u4EA4\u63A5";
  if (kind === "status") return "\u72B6\u6001";
  if (kind === "peer_message") return "\u6D88\u606F";
  return kind || "\u6D88\u606F";
}
function timeText(value) {
  const raw = typeof value === "number" ? value : Date.parse(str(value));
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function timeTextSec(value) {
  const raw = typeof value === "number" ? value : Date.parse(str(value));
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u534F\u4F5C\u53F0\u6682\u65F6\u4E0D\u53EF\u7528\uFF1B\u5355\u804A\u4E0D\u53D7\u5F71\u54CD";
  }
  if (/404|not found|未提供此管理操作|不存在/i.test(message)) {
    return "\u534F\u4F5C\u53F0\u63A5\u53E3\u672A\u5C31\u7EEA\uFF08\u7F51\u5173\u5C1A\u672A\u63D0\u4F9B huddle \u670D\u52A1\uFF09";
  }
  return message ? message.slice(0, 200) : "\u8BFB\u53D6\u5931\u8D25";
}
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("\u7F51\u5173\u8BF7\u6C42\u8D85\u65F6")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}
function newRequestId(prefix) {
  let suffix = "";
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) suffix = uuid;
  } catch {
  }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}-${Date.now().toString(36)}-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}
function displayModelName(raw) {
  const text = str(raw).trim();
  if (!text) return "";
  let name = text.includes("::") ? text.slice(text.indexOf("::") + 2) : text;
  if (name.includes("/")) name = name.split("/").pop() || name;
  return name.trim();
}
async function huddleApi(method, path, body) {
  const full = path.startsWith("/") ? path : "/api/console-management/huddle/" + path;
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    return body === void 0 ? bridge.api(method, full) : bridge.api(method, full, body);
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
    const err = data?.error;
    const code = typeof err === "string" ? err : "";
    const detail = err?.message || str(data?.message);
    throw new Error([code, detail].filter(Boolean).join(": ") || `\u8BF7\u6C42\u5931\u8D25\uFF08${response.status}\uFF09`);
  }
  return data;
}
function currentHarnessId() {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem("cmc.dsh.harness.catalog") || "null");
    const cur = str(parsed?.current);
    if (cur) return cur;
  } catch {
  }
  try {
    return str(window.localStorage?.getItem("cmc.dsh.harness"));
  } catch {
    return "";
  }
}
function waitForWindowEvent(eventName, predicate, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        window.removeEventListener(eventName, onEvent);
      } catch {
      }
      clearTimeout(timer);
      resolve(value);
    };
    const onEvent = (event) => {
      let matched = false;
      try {
        matched = predicate(event?.detail);
      } catch {
        matched = false;
      }
      if (matched) finish(event?.detail ?? null);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    try {
      if (typeof window.addEventListener !== "function") {
        finish(null);
        return;
      }
      window.addEventListener(eventName, onEvent);
    } catch {
      finish(null);
    }
  });
}
async function waitForHarness(target, timeoutMs) {
  if (!target || currentHarnessId() === target) return true;
  const detail = await waitForWindowEvent("cmc:harness", (d) => d?.current === target || d?.rejected === target, timeoutMs);
  return !!detail && detail.current === target;
}

// plugins-src/@cmc/huddle/src/styles.ts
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
  dot: { width: "7px", height: "7px", borderRadius: "50%", background: "#3fb950", flex: "none" },
  badge: {
    minWidth: "16px",
    padding: "0 4px",
    borderRadius: "8px",
    fontSize: "10px",
    lineHeight: "16px",
    background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))",
    color: "inherit",
    textAlign: "center"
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
  viewTabs: {
    display: "flex",
    gap: "20px",
    padding: "0 16px",
    flexWrap: "wrap",
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    flex: "none",
    minWidth: 0
  },
  menu: {
    position: "absolute",
    right: 0,
    top: "calc(100% + 4px)",
    zIndex: 30,
    minWidth: "148px",
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    padding: "6px",
    borderRadius: "8px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    boxShadow: "0 8px 24px rgba(0,0,0,.25)"
  },
  listPane: {
    flex: "0 1 auto",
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
    marginTop: "16px"
  },
  summary: { cursor: "pointer", fontWeight: 600, fontSize: "13px" },
  filterRow: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" },
  headTitle: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
  sectionTitle: { fontWeight: 600, margin: "16px 0 4px", fontSize: "12px" },
  // 工作行基底（源 subagent-management.css 的 .sa-task 卡片规格，色值走 DSH 主题变量）：
  // 其余视图（通信/工作流/监看/远程/待审批）的行按钮共用同一卡片形态。
  row: {
    display: "block",
    width: "100%",
    textAlign: "left",
    cursor: "pointer",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    borderRadius: "12px",
    padding: "10px 12px",
    margin: "0 0 8px",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    boxSizing: "border-box"
  },
  rowSelected: { background: "color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))" },
  rowTitle: {
    flex: "1",
    minWidth: "0",
    overflowWrap: "anywhere",
    fontWeight: 600
  },
  rowMeta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "18px", overflowWrap: "anywhere" },
  rowMetaLine: {
    color: "var(--dsw-alias-label-tertiary, inherit)",
    fontSize: "12px",
    lineHeight: "18px",
    display: "block",
    overflowWrap: "anywhere"
  },
  statusDot: { width: "7px", height: "7px", borderRadius: "50%", flex: "none", marginTop: "6px" },
  taskTitle: { fontSize: "14px", fontWeight: 600, lineHeight: "20px", margin: "4px 0 2px", overflowWrap: "anywhere" },
  inlineButton: {
    fontSize: "11px",
    padding: "1px 2px",
    borderRadius: "4px",
    cursor: "pointer",
    flex: "none",
    border: "0",
    background: "transparent",
    color: "inherit",
    textAlign: "left",
    maxWidth: "118px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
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
  barTrack: {
    height: "6px",
    borderRadius: "3px",
    flex: "1",
    background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))",
    overflow: "hidden"
  },
  barFill: { height: "100%", background: "#3fb950" },
  // 磁贴基底（源 harness-tiles.css 的 .ht-tile：边框 + 圆角 + 分区内边距）。
  card: {
    padding: "14px 16px",
    borderRadius: "14px",
    minWidth: "0",
    overflowWrap: "anywhere",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    background: "var(--dsw-alias-fill-l1, Canvas)"
  },
  panelGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
    gap: "12px"
  },
  pre: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "4px 0", fontSize: "13px", lineHeight: "20px" },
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
var RIGHT_PANEL_CSS = `
.cmc-huddle-right { container-type: inline-size; container-name: cmc-huddle-right; }
.cmc-huddle-right button, .cmc-huddle-right input, .cmc-huddle-right select { min-height: 24px; }
.cmc-huddle-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-huddle-right [hidden] { display: none !important; }
/* ---- \u6807\u7B7E\u5BFC\u822A\uFF08\u6E90 .sa-tabs\uFF09 ---- */
.cmc-huddle-tabs { display: flex; flex-wrap: wrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); flex: none; min-width: 0; }
.cmc-huddle-tabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0; border-radius: 0; background: transparent; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-huddle-tabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-huddle-tabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb); font-weight: 600; }
.cmc-huddle-tabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-huddle-tabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
.cmc-huddle-git-file { display: block; width: 100%; text-align: left; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; padding: 1px 2px; overflow-wrap: anywhere; }
.cmc-huddle-git-diff { max-height: 260px; overflow: auto; margin: 6px 0; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 18px; }
.cmc-huddle-git-diff-line { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0 8px; min-height: 18px; }
.cmc-huddle-git-diff-add { background: color-mix(in srgb, #238636 14%, transparent); }
.cmc-huddle-git-diff-del { background: color-mix(in srgb, #d1242f 14%, transparent); }
.cmc-huddle-git-diff-hunk { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 12%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-weight: 600; }
.cmc-huddle-git-diff-meta { color: var(--dsw-alias-label-tertiary, inherit); font-weight: 600; }
/* ---- \u5217\u8868/\u8BE6\u60C5\u9AA8\u67B6\uFF08\u5BB9\u5668\u67E5\u8BE2\uFF09 ---- */
.cmc-huddle-md { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.cmc-huddle-md-list { border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); min-width: 0; }
.cmc-huddle-md-detail { display: none; min-width: 0; }
.cmc-huddle-contacts { display:grid; grid-template-columns:minmax(0,1fr); gap:9px; margin:12px 0; font-size:13px; line-height:1.55; }
.cmc-huddle-contact-title { display:flex; align-items:baseline; gap:6px; font-size:12px; flex-wrap:wrap; }
.cmc-huddle-contact-title strong { font-size:13px; overflow-wrap:anywhere; }
.cmc-huddle-contact-title span,.cmc-huddle-contact-title time { opacity:.7; }
.cmc-huddle-contact-title time { margin-left:auto; }
.cmc-huddle-contacts .cmc-huddle-work-note { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.cmc-huddle-message { padding:10px 12px; margin-right:6%; border-radius:4px 14px 14px; background:var(--dsw-alias-fill-l2,rgba(128,128,128,.09)); }
.cmc-huddle-message.is-out { margin:0 0 0 6%; border-radius:14px 4px 14px 14px; background:color-mix(in srgb,var(--dsw-alias-state-info-primary,#3b82f6) 11%,transparent); }
.cmc-huddle-message .cmc-huddle-contact-title { margin-bottom:5px; align-items:center; flex-wrap:nowrap; }
.cmc-huddle-message .cmc-huddle-contact-title strong { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cmc-huddle-message .cmc-huddle-contact-title span { flex-shrink:0; }
.cmc-huddle-message .cmc-huddle-contact-title .cmc-huddle-kind { margin-left:auto; padding:2px 7px; border-radius:999px; font-size:11px; line-height:15px; background:color-mix(in srgb,currentColor 8%,transparent); opacity:1; }
.cmc-huddle-console[data-cmc-huddle-detail-open="true"] .cmc-huddle-md-list { display: none; }
.cmc-huddle-console[data-cmc-huddle-detail-open="true"] .cmc-huddle-md-detail { display: block; }
.cmc-huddle-topbar-more-menu { min-width: 132px; }
/* ---- \u5DE5\u5177\u6761\uFF08\u6E90 .sa-toolbar\uFF09 ---- */
.cmc-huddle-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; min-width: 0; }
/* ---- \u5206\u7EC4\uFF1A\u7EC4\u5934 + \u6807\u7B7E\uFF08\u6E90 .ht-tile header / .ht-tag / .ht-chip\uFF09 ---- */
.cmc-huddle-group-head { display: block; width: 100%; text-align: left; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; padding: 6px 2px; margin: 0; box-sizing: border-box; }
.cmc-huddle-group-head:focus-visible { outline-offset: -2px; border-radius: 6px; }
.cmc-huddle-group-tags { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cmc-huddle-tag { margin-left: auto; padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 999px; color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; white-space: nowrap; flex: none; }
.cmc-huddle-chip { padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 60%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; white-space: nowrap; flex: none; }
/* ---- \u5DE5\u4F5C\u884C\u5217\u8868\u4E0E\u5DE5\u4F5C\u5361\uFF08\u6E90 .sa-task + .harness-workspace-pane \u5DE5\u4F5C\u533A\u8282\u594F\uFF09 ---- */
.cmc-huddle-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-huddle-group-members { min-width: 0; }
.cmc-huddle-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; box-sizing: border-box; min-width: 0; }
.cmc-huddle-work-card:hover { background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 55%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-huddle-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-huddle-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-huddle-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-huddle-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-huddle-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-huddle-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
/* ---- \u72B6\u6001\u5FBD\u7AE0\uFF08\u6E90 .sa-task-state\uFF1A\u989C\u8272 + \u5F62\u72B6\u53CC\u91CD\u7F16\u7801\uFF09 ---- */
.cmc-huddle-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-huddle-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-huddle-state[data-state="running"]::before, .cmc-huddle-state[data-state="starting"]::before, .cmc-huddle-state[data-state="queued"]::before, .cmc-huddle-state[data-state="pending"]::before, .cmc-huddle-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-huddle-state[data-state="running"], .cmc-huddle-state[data-state="completed"], .cmc-huddle-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-huddle-state[data-state="completed"]::before, .cmc-huddle-state[data-state="settled"]::before { content: "\u2713"; }
.cmc-huddle-state[data-state="waiting_approval"], .cmc-huddle-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-huddle-state[data-state="waiting_approval"]::before, .cmc-huddle-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-huddle-state[data-state="failed"], .cmc-huddle-state[data-state="error"], .cmc-huddle-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-huddle-state[data-state="failed"]::before, .cmc-huddle-state[data-state="error"]::before, .cmc-huddle-state[data-state="timeout"]::before { content: "\xD7"; }
.cmc-huddle-state[data-state="interrupted"]::before, .cmc-huddle-state[data-state="cancelled"]::before, .cmc-huddle-state[data-state="canceled"]::before { content: "\u25A0"; }
.cmc-huddle-ended-summary { padding: 6px 8px; color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; cursor: pointer; }
/* ---- \u4EE3\u7406\u89C6\u56FE\u5207\u6362\uFF08\u5217\u8868/\u770B\u677F/\u52A8\u6001\uFF1A\u7D27\u51D1\u5206\u6BB5\uFF0C\u9009\u4E2D\u4ECD\u84DD\u8272\u7EC6\u4E0B\u5212\u7EBF\u540C\u8272\u7CFB\uFF09 ---- */
.cmc-huddle-agents-segments { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; min-width: 0; }
.cmc-huddle-agents-segment { display: inline-flex; align-items: center; min-height: 24px; padding: 2px 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); border-radius: 999px; background: transparent; color: inherit; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; flex: none; }
.cmc-huddle-agents-segment[aria-pressed="true"] { color: var(--dsw-alias-state-info-primary, #2563eb); border-color: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 12%, transparent); font-weight: 600; }
/* ---- \u770B\u677F\uFF1A\u677F\u81EA\u8EAB\u5BBD\u5EA6\u9A71\u52A8\u5217\u6570\uFF08\u5BBD\u680F\u4E09\u5217\u3001\u7A84\u680F\u7EB5\u6392\uFF09\uFF0C\u5DF2\u7ED3\u675F\u5217\u5185\u5386\u53F2\u6298\u53E0 ---- */
.cmc-huddle-board { container-type: inline-size; container-name: cmc-huddle-board; max-width: 1200px; min-width: 0; }
.cmc-huddle-board-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; min-width: 0; }
.cmc-huddle-board-col { min-width: 0; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); border-radius: 12px; padding: 10px; background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 35%, transparent); }
.cmc-huddle-board-col-title { display: block; font-weight: 600; font-size: 13px; margin: 2px 2px 8px; overflow-wrap: anywhere; }
.cmc-huddle-board-col summary.cmc-huddle-board-col-title { cursor: pointer; }
.cmc-huddle-board-cards { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; min-width: 0; }
@container cmc-huddle-board (min-width: 640px) {
  .cmc-huddle-board-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
/* ---- \u52A8\u6001\uFF1A\u5355\u5217\u5012\u5E8F\u6D41\uFF0C\u5BBD\u5EA6\u5C01\u9876\u4FBF\u4E8E\u626B\u8BFB ---- */
.cmc-huddle-activity-feed { display: flex; flex-direction: column; gap: 8px; max-width: 780px; min-width: 0; }
.cmc-huddle-activity-text { display: block; margin-top: 6px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
/* ---- \u7A7A\u72B6\u6001\uFF08\u6E90 .sa-empty\uFF09 ---- */
.cmc-huddle-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
@container cmc-huddle-right (max-width: 480px) {
  .cmc-huddle-running-count { display: none !important; }
  .cmc-huddle-topbar-pending { max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmc-huddle-tabs { gap: 4px; justify-content:space-between; }
  .cmc-huddle-work-card { padding: 10px 12px; }
}
@container cmc-huddle-right (min-width: 720px) {
  .cmc-huddle-md { flex-direction: row; }
  .cmc-huddle-md-list { flex: 0 0 320px !important; border-bottom: 0; border-right: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); display: block !important; }
  .cmc-huddle-md-detail { flex: 1 1 auto; display: block !important; min-width: 0; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="list"] .cmc-huddle-detail-back { display: none !important; }
  /* \u770B\u677F/\u52A8\u6001\u5BBD\u680F\uFF1A\u5217\u8868\u5360\u6EE1\uFF08\u591A\u5217\u5728\u677F\u81EA\u8EAB\u5BBD\u5EA6\u5185\u6392\u5E03\uFF09\uFF0C\u672A\u6253\u5F00\u8BE6\u60C5\u65F6\u4E0D\u5148\u5360\u4E00\u534A\u7ED9\u8BE6\u60C5\uFF1B\u6253\u5F00\u540E\u8BE6\u60C5\u56FA\u5B9A 360px\u3002 */
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"] .cmc-huddle-md-list,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"] .cmc-huddle-md-list { flex: 1 1 auto !important; border-right: 0; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"] .cmc-huddle-md-detail,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"] .cmc-huddle-md-detail { flex: 0 0 360px; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"][data-cmc-huddle-detail-open="false"] .cmc-huddle-md-detail,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"][data-cmc-huddle-detail-open="false"] .cmc-huddle-md-detail { display: none !important; }
}
@media (pointer: coarse) {
  .cmc-huddle-tabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
.cmc-huddle-right button:not(:disabled):active { opacity: 0.78; transition: opacity 100ms ease-out; }
@media (hover: hover) and (pointer: fine) {
  .cmc-huddle-right button:not(:disabled):hover { filter: brightness(0.96); }
}
@media (prefers-reduced-motion: reduce) {
  .cmc-huddle-right *, .cmc-huddle-right *::before, .cmc-huddle-right *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
@media (forced-colors: active) {
  .cmc-huddle-work-card, .cmc-huddle-tag, .cmc-huddle-chip, .cmc-huddle-state { border: 1px solid CanvasText; }
  .cmc-huddle-tabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-huddle-tabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-huddle-right :focus-visible { outline-color: Highlight; }
}
`;

// plugins-src/@cmc/huddle/src/agent-view-model.ts
var AGENTS_DISPLAY_STORAGE_KEY = "cmc-huddle-agents-display";
var AGENTS_ACTIVITY_FEED_LIMIT = 60;
var AGENTS_ACTIVITY_PER_AGENT_LIMIT = 8;
var DISPATCH_TEMPLATE_PATTERNS = [
  /^项目目录[:：]/,
  /^本轮权限/,
  /本轮权限（父会话实际授予）/,
  /^-\s*(审批|写入)[:：]/,
  /^按分工执行/,
  /^按约定格式回报/,
  /^再委派、部署、重启或发布须有父任务明确授权/,
  /^请按约定格式回报/
];
function isDispatchTemplateLine(line) {
  const t = line.trim();
  if (!t) return true;
  if (/^本轮任务[:：]?$/.test(t)) return true;
  return DISPATCH_TEMPLATE_PATTERNS.some((p) => p.test(t));
}
function cleanTaskText(raw) {
  const lines = str(raw).replace(/\r\n?/g, "\n").split("\n");
  const marker = lines.findIndex((l) => /^本轮任务[:：]\s*/.test(l.trim()));
  let body;
  if (marker >= 0) {
    const first = lines[marker].trim().replace(/^本轮任务[:：]\s*/, "");
    body = [first, ...lines.slice(marker + 1)];
  } else {
    body = lines;
  }
  const kept = body.map((l) => l.trim()).filter((l) => l && !isDispatchTemplateLine(l));
  return kept[0] || "";
}
function extractTaskTitle(raw) {
  return cleanTaskText(raw).slice(0, 160);
}
function isBadAgentName(raw) {
  const t = raw.trim();
  if (!t) return true;
  if (/^(审批|待审批|等待审批|权限|本轮权限|项目目录)/.test(t)) return true;
  if (t.includes("\uFF08\u7236\u4F1A\u8BDD\u5B9E\u9645\u6388\u4E88\uFF09") || t.includes("\u672C\u8F6E\u6743\u9650\uFF08")) return true;
  if (/^[A-Za-z]:[\\/]/.test(t) || /^[\\/]/.test(t)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
  return false;
}
function cleanAgentName(raw) {
  const text = extractTaskTitle(raw).trim();
  if (!text) return "";
  const first = (text.split(/[。；;]\s*/)[0] || "").trim();
  if (isBadAgentName(first) || isBadAgentName(text.split(/\s+/)[0])) return "";
  return first.slice(0, 40);
}
function agentCharterText(agent) {
  if (!agent?.charter) return "";
  return extractTaskTitle(agent.charter).slice(0, 160) || agent.charter.trim().slice(0, 160);
}
function agentServerDoingText(agent) {
  if (!agent?.doing || agent.doingSource === "observed") return "";
  const work = agent.doing.trim().replace(/^进展[:：]\s*/, "").trim();
  return isGenericActivityLabel(work) ? "" : work;
}
function agentDoingSourceLabel(agent) {
  switch (agent?.doingSource) {
    case "reported":
      return "\u5DF2\u4E0A\u62A5";
    case "plan":
      return "\u8BA1\u5212";
    case "commentary":
      return "\u8FDB\u5C55\u4E0A\u62A5";
    case "observed":
      return "\u89C2\u5BDF";
    default:
      return "";
  }
}
function agentTaskTitle(agent) {
  if (!agent) return "";
  return (agentCharterText(agent) || extractTaskTitle(agent.currentTask)).slice(0, 120);
}
function agentDisplayName(agent) {
  if (!agent) return "";
  return cleanAgentName(agent.name) || cleanAgentName(agentTaskTitle(agent)) || cleanAgentName(agent.role) || "";
}
function shortAgentId(agentId) {
  const short = agentId.includes(":") ? agentId.split(":").pop() || agentId : agentId;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(short)) return "";
  return /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(short) ? "" : short;
}
function agentLabel(agent) {
  const primary = agentDisplayName(agent) || (agent.harness ? `${agent.harness} \u4F1A\u8BDD` : "\u672A\u547D\u540D\u4F1A\u8BDD");
  const short = shortAgentId(agent.agentId);
  return short ? `${primary} \xB7 ${short}` : primary;
}
function agentMetaLine(agent) {
  return [agent.harness, displayModelName(agent.model), agent.effort ? `\u601D\u8003\u5F3A\u5EA6 ${agent.effort}` : "", agent.projectName].filter(Boolean).join(" \xB7 ");
}
function activityEntryText(entry) {
  const label = entry.label.trim();
  if (!label) return "";
  if (entry.kind === "turn" || entry.kind === "approval" || entry.kind === "error") return label;
  if (entry.status === "ok" || entry.status === "completed") return label + " \xB7 \u5DF2\u5B8C\u6210";
  if (entry.status === "error") return label + " \xB7 \u5931\u8D25";
  if (entry.status === "cancelled") return label + " \xB7 \u5DF2\u4E2D\u65AD";
  return label;
}
function activityText(agent) {
  const entry = agent.activity || agent.recentActivities?.[0];
  return entry ? activityEntryText(entry) : "";
}
function isGenericActivityLabel(label) {
  const t = label.trim().replace(/\s+/g, " ");
  if (!t) return true;
  if (/^(正在)?(执行|运行)(命令|工具|指令)(中|了)?$/.test(t)) return true;
  if (/^(调用|使用)(工具|命令)(中)?$/.test(t)) return true;
  if (/^(工具调用|命令执行)$/.test(t)) return true;
  return /^(exec|execute|command|tool|run command|executing command|running command|tool call)$/i.test(t);
}
function meaningfulActivityText(entry) {
  if (!entry) return "";
  const rawLabel = entry.label.trim();
  if (!rawLabel || isGenericActivityLabel(rawLabel)) return "";
  const label = extractTaskTitle(rawLabel);
  if (!label || isGenericActivityLabel(label)) return "";
  return activityEntryText({ ...entry, label });
}
function agentRecentActivities(agent) {
  if (!agent) return [];
  if (agent.recentActivities?.length) return agent.recentActivities;
  return agent.activity ? [agent.activity] : [];
}
function progressActivityEntry(agent) {
  for (const entry of agentRecentActivities(agent)) {
    if (entry.kind === "progress" && meaningfulActivityText(entry)) return entry;
  }
  return null;
}
function toolActivityEntry(agent) {
  for (const entry of agentRecentActivities(agent)) {
    if (entry.kind !== "progress" && meaningfulActivityText(entry)) return entry;
  }
  return null;
}
function currentActivityEntry(agent) {
  return progressActivityEntry(agent) || toolActivityEntry(agent);
}
function agentCurrentActionText(agent) {
  const server = agentServerDoingText(agent);
  return server || meaningfulActivityText(currentActivityEntry(agent));
}
function agentActivityTimeText(agent) {
  if (!agent) return "";
  const entry = currentActivityEntry(agent) || toolActivityEntry(agent);
  return entry?.updatedAt && timeText(entry.updatedAt) || timeText(agent.updatedAt) || (agent.terminalState ? timeText(agent.endedAt) : "");
}
function agentListActionText(agent) {
  if (!agent) return "";
  const strip = (t) => agent.terminalState ? t.replace(/ · (已完成|失败|已中断)$/, "") : t;
  const serverDoing = agentServerDoingText(agent);
  if (serverDoing) {
    const parts2 = [strip(serverDoing)];
    const toolText2 = meaningfulActivityText(toolActivityEntry(agent));
    if (toolText2 && toolText2 !== serverDoing && toolText2 !== agentTaskTitle(agent)) parts2.push(strip(toolText2));
    return parts2.join(" \xB7 ");
  }
  const task = agentTaskTitle(agent);
  const last = Boolean(agent.terminalState) || agent.status === "idle";
  const parts = [];
  const shown = /* @__PURE__ */ new Set();
  const progressText = meaningfulActivityText(progressActivityEntry(agent));
  if (progressText && progressText !== task) {
    shown.add(strip(progressText));
    parts.push(`${last ? "\u6700\u540E\u8FDB\u5C55" : "\u8FDB\u5C55"} ${strip(progressText)}`);
  }
  const toolText = meaningfulActivityText(toolActivityEntry(agent));
  if (toolText && toolText !== task && !shown.has(strip(toolText))) {
    parts.push(!progressText && last ? `\u6700\u540E\u52A8\u4F5C ${strip(toolText)}` : strip(toolText));
  }
  return parts.join(" \xB7 ");
}
function agentCurrentActionLine(agent) {
  if (!agent) return "";
  const parts = [agentStatusText(agent)];
  const act = agentListActionText(agent);
  if (act) parts.push(act);
  const stamp = agentActivityTimeText(agent);
  if (stamp) parts.push(stamp);
  return parts.join(" \xB7 ");
}
function agentStatusDotColor(agent) {
  if (!agent) return "var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))";
  if (agent.terminalState) {
    if (agent.terminalState === "failed") return "var(--dsw-alias-state-error-primary, #d1242f)";
    if (agent.terminalState === "completed") return "#238636";
    return "var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))";
  }
  if (agent.status === "error") return "var(--dsw-alias-state-error-primary, #d1242f)";
  if (agent.status === "waiting_approval" || agent.status === "waiting_lease" || agent.waitingReason) return "#b45309";
  if (agent.status === "running" || agent.status === "starting") return "#238636";
  return "var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))";
}
function initiatorText(agent) {
  const init = agent.initiator;
  if (!init) return "";
  const label = str(init.label).trim();
  if (init.kind === "unknown") return label || "\u72EC\u7ACB\u4F1A\u8BDD";
  const generic = init.kind === "session" ? "\u7236\u4F1A\u8BDD" : init.kind === "workflow" ? "\u5DE5\u4F5C\u6D41" : "\u8FDC\u7A0B MCP";
  return `\u7531 ${label || generic} \u53D1\u8D77`;
}
function agentDoingText(agent) {
  if (!agent) return "";
  const server = agentServerDoingText(agent);
  if (server) return server;
  const act = agentCurrentActionText(agent);
  if (act) return act.slice(0, 160);
  return agentTaskTitle(agent);
}
function agentTaskInfoText(agent) {
  if (!agent) return "";
  return agentDoingText(agent) || `${agentStatusText(agent)} \xB7 \u6682\u65E0\u4EFB\u52A1\u4FE1\u606F`;
}
function parentSessionIdOf(agent) {
  return agent?.initiator?.kind === "session" ? str(agent.initiator.sessionId) : "";
}
function isRealSession(agent) {
  return Boolean(agent?.sessionId) && !agent.sessionId.startsWith("workflow:");
}
function agentMatchesStatusFilter(agent, filter) {
  if (filter === "all") return true;
  if (filter === "ended") return Boolean(agent.terminalState);
  if (agent.terminalState) return false;
  if (filter === "running") return agent.status === "running" || agent.status === "starting";
  return agent.status === "waiting" || agent.status === "waiting_approval" || agent.status === "waiting_lease" || agent.status === "queued" || agent.waitingReason === "queued" || agent.waitingReason === "waiting_lease" || agent.waitingReason === "waiting_approval" || agent.waitingReason === "waiting_dependency";
}
function filterAgentsByStatus(agents, filter) {
  return agents.filter((a) => agentMatchesStatusFilter(a, filter));
}
function agentsDisplayModeFromStorage(raw) {
  return raw === "board" || raw === "activity" ? raw : "list";
}
function loadAgentsDisplayMode() {
  try {
    return agentsDisplayModeFromStorage(window.localStorage?.getItem(AGENTS_DISPLAY_STORAGE_KEY));
  } catch {
    return "list";
  }
}
function saveAgentsDisplayMode(mode) {
  try {
    window.localStorage?.setItem(AGENTS_DISPLAY_STORAGE_KEY, mode);
  } catch {
  }
}
function agentMatchesAgentsSearch(agent, query) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = [
    agentLabel(agent),
    agentDisplayName(agent),
    str(agent.name),
    agent.role,
    agent.harness,
    displayModelName(agent.model),
    agent.projectName,
    agent.workspace,
    initiatorText(agent),
    str(agent.initiator?.label),
    agentTaskTitle(agent),
    agentCharterText(agent),
    str(agent.charter),
    str(agent.doing),
    agentDoingText(agent),
    agentCurrentActionText(agent),
    ...agentChangedFiles(agent),
    ...agent.files || []
  ].filter(Boolean).join("\n").toLowerCase();
  return tokens.every((t) => haystack.includes(t));
}
function filterAgentsForAgentsView(agents, filter, query) {
  return agents.filter((a) => agentMatchesStatusFilter(a, filter) && agentMatchesAgentsSearch(a, query));
}
var RIGHT_STATUS_RANK = {
  error: 0,
  waiting_approval: 1,
  waiting_lease: 2,
  running: 3,
  starting: 4,
  queued: 5,
  pending: 6,
  idle: 7
};
function sortRightAgents(members) {
  const stamp = (v) => {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  };
  const rankOf = (a) => a.terminalState ? 9 : RIGHT_STATUS_RANK[a.status] ?? 8;
  return [...members].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    const diff = stamp(b.updatedAt) - stamp(a.updatedAt);
    return diff !== 0 ? diff : a.agentId.localeCompare(b.agentId);
  });
}
function agentsBoardBucket(agent) {
  if (agent.terminalState) return "ended";
  if (agent.status === "running" || agent.status === "starting") return "running";
  return "waiting";
}
function partitionAgentsForBoard(agents) {
  const out = { running: [], waiting: [], ended: [] };
  for (const a of agents) out[agentsBoardBucket(a)].push(a);
  out.running = sortRightAgents(out.running);
  out.waiting = sortRightAgents(out.waiting);
  out.ended = sortRightAgents(out.ended);
  return out;
}
function activityFeedTimeMs(value) {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}
function buildAgentsActivityFeed(agents, limit = AGENTS_ACTIVITY_FEED_LIMIT) {
  const items = [];
  let ord = 0;
  for (const agent of agents) {
    const seen = /* @__PURE__ */ new Set();
    const serverDoing = agentServerDoingText(agent);
    const entries = [];
    const pushEntry = (entry) => {
      const text = meaningfulActivityText(entry);
      if (!text || text === serverDoing) return;
      const key = [entry.kind, entry.label.trim(), entry.status || "", entry.updatedAt || "", text].join("\0");
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ entry, text });
    };
    if (serverDoing) entries.push({ entry: { kind: agent.doingSource === "observed" ? "tool" : "progress", label: serverDoing, updatedAt: agent.updatedAt }, text: serverDoing });
    for (const e of agent.recentActivities || []) pushEntry(e);
    if (agent.activity) pushEntry(agent.activity);
    for (const { entry, text } of entries.slice(0, AGENTS_ACTIVITY_PER_AGENT_LIMIT)) {
      items.push({ agent, text, at: entry.updatedAt, atMs: activityFeedTimeMs(entry.updatedAt), receipt: false, entry, ord: ord++ });
    }
    if (agent.terminalState) {
      const resultLine = extractTaskTitle(agent.resultSummary);
      const stripState = (t) => t.replace(/ · (已完成|失败|已中断)$/, "").trim().toLowerCase();
      const duplicate = resultLine && entries.some(({ entry, text }) => stripState(text) === stripState(resultLine) || entry.label.trim().toLowerCase() === resultLine.toLowerCase());
      if (resultLine && !duplicate) {
        const at = agent.endedAt || entries[0]?.entry.updatedAt || agent.updatedAt;
        items.push({ agent, text: resultLine, at, atMs: activityFeedTimeMs(at), receipt: true, ord: ord++ });
      } else if (!resultLine && !entries.length) {
        const at = agent.endedAt || agent.updatedAt;
        items.push({ agent, text: `${terminalStateLabel(agent.terminalState) || "\u5DF2\u7ED3\u675F"}\uFF08\u65E0\u7ED3\u679C\u6458\u8981\uFF09`, at, atMs: activityFeedTimeMs(at), receipt: true, ord: ord++ });
      }
    }
  }
  items.sort((a, b) => b.atMs - a.atMs || a.ord - b.ord);
  return items.slice(0, Math.max(0, limit)).map(({ ord: _ord, ...item }) => item);
}
function agentFilesLine(agent) {
  if (!agent) return "";
  const files = agentChangedFiles(agent);
  return files.length ? filesSummary(files) : "";
}
function filesSummary(files) {
  if (files.length <= 2) return files.join("\u3001");
  return `${files[0]}\u3001${files[1]} \u7B49 ${files.length} \u4E2A\u6587\u4EF6`;
}
function isTerminalAgent(agent) {
  return Boolean(agent?.terminalState);
}
function activeMembers(group) {
  return group.members.filter((m) => !m.terminalState);
}
function terminalMembers(group) {
  return group.members.filter((m) => Boolean(m.terminalState));
}
function isEndedGroup(group) {
  return group.status === "completed" || group.status === "settled" || activeMembers(group).length === 0;
}
function agentStatusText(agent) {
  if (agent.terminalState) return terminalStateLabel(agent.terminalState);
  return statusLabel(agent.status);
}
function queueText(agent) {
  if (agent.queuePosition !== void 0) return `\u6392\u961F\u7B2C ${agent.queuePosition + 1} \u4F4D`;
  return agent.waitingReason === "queued" ? waitingReasonLabel("queued") : "";
}
function formatDurationMs(ms) {
  if (ms === void 0 || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1e3) return `${Math.round(ms)}ms`;
  if (ms < 6e4) return `${(ms / 1e3).toFixed(1).replace(/\.0$/, "")}s`;
  const totalSec = Math.round(ms / 1e3);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec ? `${min}\u5206${sec}\u79D2` : `${min}\u5206`;
}
function agentChangedFiles(agent) {
  if (agent.terminalState) return agent.changedFiles || agent.files || [];
  return agent.files || [];
}
function blockingText(agent) {
  const parts = [];
  const reason = agent.waitingReason ? waitingReasonLabel(agent.waitingReason) : "";
  if (reason) parts.push(reason);
  const queue = queueText(agent);
  if (queue && queue !== reason) parts.push(queue);
  const conflict = agent.leaseConflict;
  if (conflict?.path) {
    parts.push(`\u51B2\u7A81\uFF1A${conflict.path}${conflict.holderLabel ? `\uFF08${conflict.holderLabel} \u5360\u7528\uFF09` : conflict.holderTaskId ? `\uFF08${conflict.holderTaskId} \u5360\u7528\uFF09` : ""}`);
  }
  return parts.join(" \xB7 ");
}
function dependencyText(agent) {
  if (!agent.dependsOn?.length) return "";
  const mode = agent.dependencyMode === "all" || agent.dependencyMode === "all_success" ? "\u5168\u90E8\u6EE1\u8DB3" : agent.dependencyMode === "any" ? "\u4EFB\u4E00\u6EE1\u8DB3" : agent.dependencyMode ? `\u95E8\u63A7 ${agent.dependencyMode}` : "";
  return `${agentLabel(agent)} \u4F9D\u8D56 ${agent.dependsOn.join("\u3001")}${mode ? `\uFF08${mode}\uFF09` : ""}`;
}
function stepsQuotaText(group) {
  const s = group.steps;
  if (!s) return "";
  return `${s.done}/${s.total} \u6B65 \xB7 ${s.running} \u6267\u884C\u4E2D \xB7 ${s.waiting} \u7B49\u5F85\u4E2D \xB7 ${s.queued} \u6392\u961F\u4E2D \xB7 ${s.failed} \u5931\u8D25`;
}
function artifactSummaryText(artifact) {
  const parts = [`${artifact.artifactId}@${artifact.revision}`];
  if (artifact.contracts.length) parts.push(`\u5951\u7EA6 ${artifact.contracts.join("\u3001")}`);
  if (artifact.summary) parts.push(artifact.summary);
  if (artifact.breaking) parts.push("\u542B\u7834\u574F\u6027\u53D8\u66F4");
  return parts.join(" \xB7 ");
}
function sortGroupsForDisplay(groups) {
  const rank = (kind) => kind === "workflow" ? 0 : kind === "batch" ? 1 : kind === "huddle" ? 2 : 3;
  return groups.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g.kind) - rank(b.g.kind) || a.i - b.i).map((x) => x.g);
}
function waitingText(agent, pendingOfAgent) {
  const summary = str(pendingOfAgent?.summary).trim();
  if (summary && (agent.status === "waiting_approval" || agent.status === "waiting_lease" || agent.waitingReason === "waiting_approval")) return summary;
  if (agent.waitingReason) return waitingReasonLabel(agent.waitingReason);
  if (agent.status !== "waiting_approval" && agent.status !== "waiting_lease") return "";
  const act = currentActivityEntry(agent) || agent.activity;
  if (act && (act.status === "waiting_approval" || act.kind === "approval")) return act.label.trim();
  return "";
}
function agentTimeText(agent) {
  const parts = [];
  const started = agent.startedAt ? timeText(agent.startedAt) : "";
  if (started) parts.push(`\u5F00\u59CB ${started}`);
  const waiting = agent.waitingSince ? timeText(agent.waitingSince) : "";
  if (waiting) parts.push(`\u7B49\u5F85\u81EA ${waiting}`);
  const latest = [agent.updatedAt, agent.activity?.updatedAt, ...(agent.recentActivities || []).map((e) => e.updatedAt)].filter(Boolean).sort((a, b) => activityFeedTimeMs(b) - activityFeedTimeMs(a))[0];
  const updated = latest ? timeText(latest) : "";
  if (updated) parts.push(`\u66F4\u65B0 ${updated}`);
  return parts.join(" \xB7 ");
}

// plugins-src/@cmc/huddle/src/host-nav.ts
var HUDDLE_TAB_ID = "@cmc/huddle/right";
var HUDDLE_TAB_KIND = "cmcHuddle";
var HUDDLE_TAB_TITLE = "\u534F\u4F5C\u53F0";
var HUDDLE_OPEN_EVENT = "cmc-huddle:open";
var HUDDLE_OPEN_RIGHT_EVENT = "cmc-huddle:open-right";
var HUDDLE_OPEN_FULL_EVENT = "cmc-huddle:open-full";
var PENDING_GROUP_WAIT_MS = 15e3;
function workflowRunGroupId(runId) {
  return "workflow:" + runId;
}
function normalizeHuddleOpenDetail(detail) {
  if (!detail || typeof detail !== "object") return null;
  const d = detail;
  const runId = str(d.runId);
  const workflowId = str(d.workflowId);
  let groupId = str(d.groupId);
  if (!groupId && runId) groupId = workflowRunGroupId(runId);
  if (!groupId) return null;
  const out = { groupId, runId, workflowId };
  return out;
}
function resolvePendingGroup(snapshot, target, ageMs) {
  if (snapshot && snapshot.groups.some((g) => g.groupId === target.groupId)) return "found";
  if (Number.isFinite(ageMs) && ageMs >= PENDING_GROUP_WAIT_MS) return "missing";
  return "waiting";
}
function openHuddlePanel(detail) {
  const target = detail === void 0 ? null : normalizeHuddleOpenDetail(detail);
  try {
    window.dispatchEvent(target ? new CustomEvent(HUDDLE_OPEN_EVENT, { detail: target }) : new CustomEvent(HUDDLE_OPEN_EVENT));
  } catch {
  }
}
function huddleTabDefinition() {
  return { id: HUDDLE_TAB_ID, kind: HUDDLE_TAB_KIND, priority: "extension", title: () => HUDDLE_TAB_TITLE };
}
function openHuddleRightTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    ctx.sidebarRight.openTab(HUDDLE_TAB_KIND);
    return true;
  } catch (error) {
    console.error("[cmc-huddle] \u6253\u5F00\u53F3\u4FA7\u534F\u4F5C\u53F0\u5931\u8D25\uFF1A", error);
    return false;
  }
}
function openHuddleRightPanel() {
  try {
    window.dispatchEvent(new CustomEvent(HUDDLE_OPEN_RIGHT_EVENT));
  } catch {
  }
}
function openHuddleFullPanel() {
  try {
    window.dispatchEvent(new CustomEvent(HUDDLE_OPEN_FULL_EVENT));
  } catch {
  }
}
var rightPanelMountedGetter;
function setRightPanelMountedGetter(getter) {
  rightPanelMountedGetter = getter;
}
function currentMountedSessionId() {
  try {
    return str(rightPanelMountedGetter?.());
  } catch {
    return "";
  }
}
var rightDirectedTarget = null;
function setRightDirectedTarget(target) {
  rightDirectedTarget = target;
}
function getRightDirectedTarget() {
  return rightDirectedTarget;
}

// plugins-src/@cmc/huddle/src/usage-concurrency.ts
function usageNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : void 0;
}
function normalizeSessionUsage(payload) {
  const tokens = payload?.tokens;
  if (!tokens || typeof tokens !== "object") return null;
  const src = tokens;
  const out = {};
  const total = usageNumber(src.total);
  if (total !== void 0) out.total = total;
  const input = usageNumber(src.input);
  if (input !== void 0) out.input = input;
  const output = usageNumber(src.output);
  if (output !== void 0) out.output = output;
  const reasoning = usageNumber(src.reasoning);
  if (reasoning !== void 0) out.reasoning = reasoning;
  const context = usageNumber(src.context);
  if (context !== void 0) out.context = context;
  const contextWindow = usageNumber(src.contextWindow);
  if (contextWindow !== void 0) out.contextWindow = contextWindow;
  return Object.keys(out).length ? out : null;
}
async function fetchSessionUsage(sessionId) {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return null;
  const payload = await withTimeout(
    huddleApi("GET", `/api/usage?threadId=${encodeURIComponent(sessionId)}&tokensOnly=1`),
    REQUEST_TIMEOUT_MS
  );
  return normalizeSessionUsage(payload);
}
function formatTokenCount(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1e3) return String(Math.round(n));
  if (n < 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return Math.round(n / 1e3) + "k";
}
function usageLine(usage) {
  if (!usage) return "";
  const parts = [];
  if (usage.total !== void 0) parts.push(`\u603B\u91CF ${formatTokenCount(usage.total)}`);
  if (usage.input !== void 0) parts.push(`\u8F93\u5165 ${formatTokenCount(usage.input)}`);
  if (usage.output !== void 0) parts.push(`\u8F93\u51FA ${formatTokenCount(usage.output)}`);
  if (usage.context !== void 0 && usage.contextWindow !== void 0 && usage.contextWindow > 0) {
    parts.push(`\u4E0A\u4E0B\u6587 ${formatTokenCount(usage.context)}/${formatTokenCount(usage.contextWindow)}`);
  }
  return parts.join(" \xB7 ");
}
var CONCURRENCY_DEFAULTS = { globalMax: 10, perParentMax: 5, defaultPerHarness: 5 };
var CONCURRENCY_FIELDS = [
  { key: "globalMax", label: "\u5168\u5C40\u4E0A\u9650" },
  { key: "perParentMax", label: "\u5355\u7236\u4F1A\u8BDD\u4E0A\u9650" },
  { key: "defaultPerHarness", label: "\u5355 Harness \u9ED8\u8BA4\u4E0A\u9650" }
];
function concurrencyPositive(value, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 1e5 ? n : fallback;
}
function normalizeConcurrency(payload) {
  const root = payload && typeof payload === "object" ? payload : {};
  const c = root.concurrency && typeof root.concurrency === "object" ? root.concurrency : null;
  if (!c) return null;
  const policy = c.policy && typeof c.policy === "object" ? c.policy : {};
  const active = c.active && typeof c.active === "object" ? c.active : {};
  const queued = c.queued && typeof c.queued === "object" ? c.queued : {};
  return {
    policy: {
      globalMax: concurrencyPositive(policy.globalMax, CONCURRENCY_DEFAULTS.globalMax),
      perParentMax: concurrencyPositive(policy.perParentMax, CONCURRENCY_DEFAULTS.perParentMax),
      defaultPerHarness: concurrencyPositive(policy.defaultPerHarness, CONCURRENCY_DEFAULTS.defaultPerHarness)
    },
    activeCount: finiteNonNegative(c.activeCount) ?? finiteNonNegative(active.total) ?? null,
    queuedCount: finiteNonNegative(c.queuedCount) ?? finiteNonNegative(queued.total) ?? null
  };
}
function parseConcurrencyForm(values) {
  const body = {};
  for (const { key, label } of CONCURRENCY_FIELDS) {
    const text = str(values[key]).trim();
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 1e5) {
      return { ok: false, field: key, message: `\u8BF7\u8F93\u5165\u6B63\u6574\u6570\uFF081\u2013100000\uFF09\uFF1A${label}` };
    }
    body[key] = n;
  }
  return { ok: true, body };
}
async function fetchConcurrencyPolicy() {
  const payload = await withTimeout(huddleApi("GET", "/api/cross-harness/concurrency"), REQUEST_TIMEOUT_MS);
  const view = normalizeConcurrency(payload);
  if (!view) throw new Error("\u5E76\u53D1\u8BBE\u7F6E\u672A\u8FD4\u56DE");
  return view;
}
async function saveConcurrencyPolicy(body) {
  const payload = await withTimeout(huddleApi("POST", "/api/cross-harness/concurrency-policy", {
    globalMax: body.globalMax,
    perParentMax: body.perParentMax,
    defaultPerHarness: body.defaultPerHarness
  }), REQUEST_TIMEOUT_MS);
  const view = normalizeConcurrency(payload);
  if (!view) throw new Error("\u5E76\u53D1\u8BBE\u7F6E\u672A\u8FD4\u56DE");
  return view;
}

// plugins-src/@cmc/huddle/src/snapshot.ts
var STREAM_FALLBACK_POLL_MS = 3e4;
var STREAM_BACKOFF_MS = [1e3, 2e3, 5e3, 15e3];
var DOING_SOURCES = /* @__PURE__ */ new Set(["reported", "plan", "commentary", "observed"]);
var WAITING_REASONS = /* @__PURE__ */ new Set(["waiting_lease", "waiting_dependency", "waiting_approval", "queued"]);
var TERMINAL_STATES = /* @__PURE__ */ new Set(["completed", "failed", "interrupted", "skipped"]);
var AGENT_ACTIONS = ["steer", "pause", "resume", "retry", "cancel"];
function normalizeActivity(raw) {
  if (typeof raw === "string") {
    const label2 = raw.trim();
    return label2 ? { kind: "", label: label2, updatedAt: "" } : void 0;
  }
  if (!raw || typeof raw !== "object") return void 0;
  const a = raw;
  const label = str(a.label) || str(a.text) || str(a.title);
  if (!label) return void 0;
  const rawUpdated = a.updatedAt;
  const updatedAt = typeof rawUpdated === "number" && Number.isFinite(rawUpdated) ? new Date(rawUpdated).toISOString() : str(rawUpdated);
  const out = { kind: str(a.kind), label, updatedAt };
  const status = str(a.status);
  if (status) out.status = status;
  return out;
}
function normalizeRecentActivities(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of raw) {
    const act = normalizeActivity(item);
    if (!act) continue;
    const entry = { kind: act.kind, label: act.label.trim().slice(0, 500), updatedAt: act.updatedAt };
    if (act.status) entry.status = act.status;
    if (!entry.label) continue;
    const key = `${entry.kind}\0${entry.label}\0${entry.status || ""}\0${entry.updatedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= 20) break;
  }
  return out.length ? out : void 0;
}
function normalizeInitiator(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const i = raw;
  const rawKind = str(i.kind);
  const kind = rawKind === "session" || rawKind === "workflow" || rawKind === "remote_mcp" ? rawKind : "unknown";
  const out = { kind, label: str(i.label) };
  const sessionId = str(i.sessionId);
  if (sessionId) out.sessionId = sessionId;
  const agentId = str(i.agentId);
  if (agentId) out.agentId = agentId;
  const harness = str(i.harness);
  if (harness) out.harness = harness;
  return out;
}
function normalizeFiles(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  for (const f of raw) {
    const p = typeof f === "string" ? f.trim() : f && typeof f === "object" ? str(f.path) || str(f.name) : "";
    if (p && !out.includes(p)) out.push(p);
    if (out.length >= 200) break;
  }
  return out.length ? out : void 0;
}
function normalizeStringList(raw, max = 100) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  for (const v of raw) {
    const s = typeof v === "string" ? v.trim() : "";
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out.length ? out : void 0;
}
function normalizeWriteLeases(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  for (const item of raw) {
    const w = item && typeof item === "object" ? item : {};
    const path = str(w.path).trim();
    if (!path) continue;
    out.push({
      leaseId: str(w.leaseId),
      scopeKey: str(w.scopeKey),
      holderTaskId: str(w.holderTaskId),
      holderLabel: str(w.holderLabel),
      path,
      kind: str(w.kind),
      acquiredAt: str(w.acquiredAt),
      expiresAt: str(w.expiresAt)
    });
    if (out.length >= 100) break;
  }
  return out.length ? out : void 0;
}
function normalizeLeaseConflict(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const c = raw;
  const path = str(c.path).trim();
  if (!path) return void 0;
  const out = { path };
  const leaseId = str(c.leaseId);
  if (leaseId) out.leaseId = leaseId;
  const holderTaskId = str(c.holderTaskId);
  if (holderTaskId) out.holderTaskId = holderTaskId;
  const holderLabel = str(c.holderLabel);
  if (holderLabel) out.holderLabel = holderLabel;
  const kind = str(c.kind);
  if (kind) out.kind = kind;
  const expiresAt = str(c.expiresAt);
  if (expiresAt) out.expiresAt = expiresAt;
  return out;
}
function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return void 0;
  const out = [];
  for (const item of raw) {
    const a = item && typeof item === "object" ? item : {};
    const artifactId = str(a.artifactId).trim();
    if (!artifactId) continue;
    const summary = {
      scopeKey: str(a.scopeKey),
      artifactId,
      revision: num(a.revision),
      producerTaskId: str(a.producerTaskId),
      summary: str(a.summary),
      files: normalizeFiles(a.files) || [],
      contracts: normalizeStringList(a.contracts) || [],
      breaking: a.breaking === true,
      updatedAt: str(a.updatedAt)
    };
    const scopeRevision = finiteNonNegative(a.scopeRevision);
    if (scopeRevision !== void 0) summary.scopeRevision = scopeRevision;
    out.push(summary);
    if (out.length >= 100) break;
  }
  return out.length ? out : void 0;
}
function normalizeAgent(raw) {
  const a = raw;
  const agentId = str(a?.agentId) || str(a?.id);
  if (!a || !agentId) return null;
  const node = {
    agentId,
    sessionId: str(a.sessionId),
    harness: str(a.harness),
    workspace: str(a.workspace),
    projectName: str(a.projectName),
    model: str(a.model),
    role: str(a.role),
    currentTask: str(a.currentTask),
    status: str(a.status) || "idle",
    groupId: str(a.groupId),
    startedAt: str(a.startedAt),
    waitingSince: str(a.waitingSince),
    updatedAt: str(a.updatedAt)
  };
  const rawName = str(a.name).trim() || str(a.label).trim() || str(a.taskName).trim();
  const cleanedName = rawName ? cleanAgentName(rawName) : "";
  if (cleanedName) node.name = cleanedName;
  const effort = str(a.effort).trim();
  if (effort) node.effort = effort;
  const charter = str(a.charter).trim();
  if (charter) node.charter = charter.slice(0, 2e3);
  if (Array.isArray(a.externalMail)) node.externalMail = a.externalMail.map(str).filter(Boolean).slice(-3);
  const doingText = str(a.doing).trim();
  const doingSourceRaw = str(a.doingSource).trim();
  if (doingText) {
    node.doing = doingText.slice(0, 1e3);
    if (DOING_SOURCES.has(doingSourceRaw)) node.doingSource = doingSourceRaw;
  }
  const activity = normalizeActivity(a.activity);
  if (activity) node.activity = activity;
  const recentActivities = normalizeRecentActivities(a.recentActivities);
  if (recentActivities) node.recentActivities = recentActivities;
  const files = normalizeFiles(a.files);
  if (files) node.files = files;
  const initiator = normalizeInitiator(a.initiator);
  if (initiator) node.initiator = initiator;
  const taskId = str(a.taskId).trim();
  if (taskId) node.taskId = taskId;
  const waitingReason = str(a.waitingReason).trim();
  if (WAITING_REASONS.has(waitingReason)) node.waitingReason = waitingReason;
  const dependsOn = normalizeStringList(a.dependsOn, 50);
  if (dependsOn) node.dependsOn = dependsOn;
  const dependencyMode = str(a.dependencyMode).trim();
  if (dependencyMode) node.dependencyMode = dependencyMode;
  const queuePosition = finiteNonNegative(a.queuePosition);
  if (queuePosition !== void 0) node.queuePosition = queuePosition;
  const terminalState = str(a.terminalState).trim();
  if (TERMINAL_STATES.has(terminalState)) node.terminalState = terminalState;
  const resultSummary = str(a.resultSummary).trim();
  if (resultSummary) node.resultSummary = resultSummary.slice(0, 1e3);
  const changedFiles = normalizeFiles(a.changedFiles);
  if (changedFiles) node.changedFiles = changedFiles;
  const endedAt = str(a.endedAt).trim();
  if (endedAt) node.endedAt = endedAt;
  const durationMs = finiteNonNegative(a.durationMs);
  if (durationMs !== void 0) node.durationMs = durationMs;
  const writeLeases = normalizeWriteLeases(a.writeLeases);
  if (writeLeases) node.writeLeases = writeLeases;
  const leaseConflict = normalizeLeaseConflict(a.leaseConflict);
  if (leaseConflict) node.leaseConflict = leaseConflict;
  if (Array.isArray(a.availableActions)) {
    const actions = [];
    for (const item of a.availableActions) {
      const action = str(item).trim();
      if (AGENT_ACTIONS.includes(action) && !actions.includes(action)) actions.push(action);
    }
    node.availableActions = actions;
  }
  return node;
}
function normalizeSteps(raw) {
  if (!raw || typeof raw !== "object") return null;
  const s = raw;
  const steps = {
    done: num(s.done),
    total: num(s.total),
    running: num(s.running),
    waiting: num(s.waiting),
    queued: num(s.queued),
    failed: num(s.failed)
  };
  return steps.total > 0 || steps.done > 0 || steps.queued > 0 ? steps : null;
}
function normalizeGroup(raw, byId) {
  const g = raw;
  const groupId = str(g?.groupId) || str(g?.id);
  if (!g || !groupId) return null;
  const members = (Array.isArray(g.members) ? g.members : []).map(normalizeAgent).filter((a) => a !== null);
  const memberAgentIds = (Array.isArray(g.memberAgentIds) ? g.memberAgentIds : []).filter((v) => typeof v === "string" && Boolean(v));
  const memberById = new Map(members.map((m) => [m.agentId, m]));
  const activeIds = [];
  const knownTerminal = (id) => Boolean((memberById.get(id) || byId.get(id))?.terminalState);
  for (const id of memberAgentIds) {
    if (knownTerminal(id) || activeIds.includes(id)) continue;
    activeIds.push(id);
  }
  for (const m of members) {
    if (!m.terminalState && !activeIds.includes(m.agentId)) activeIds.push(m.agentId);
  }
  const resolved = [...members];
  for (const id of activeIds) {
    if (memberById.has(id)) continue;
    const cand = byId.get(id);
    if (cand && !cand.terminalState) resolved.push(cand);
  }
  const group = {
    groupId,
    kind: str(g.kind) || "huddle",
    title: str(g.title) || groupId,
    status: str(g.status) || "idle",
    memberAgentIds: activeIds,
    members: resolved,
    grantIds: (Array.isArray(g.grantIds) ? g.grantIds : []).filter((v) => typeof v === "string"),
    steps: normalizeSteps(g.steps),
    updatedAt: str(g.updatedAt)
  };
  const writeLeases = normalizeWriteLeases(g.writeLeases);
  if (writeLeases) group.writeLeases = writeLeases;
  const artifacts = normalizeArtifacts(g.artifacts);
  if (artifacts) group.artifacts = artifacts;
  return group;
}
function normalizePending(raw) {
  const p = raw;
  const requestId = str(p?.requestId) || str(p?.id);
  if (!p || !requestId) return null;
  const questionsRaw = Array.isArray(p.questions) ? p.questions : [];
  return {
    requestId,
    kind: str(p.kind) || "approval",
    agentId: str(p.agentId),
    groupId: str(p.groupId),
    projectName: str(p.projectName),
    summary: str(p.summary) || str(p.title) || "\u9700\u8981\u4F60\u7684\u786E\u8BA4",
    createdAt: str(p.createdAt),
    questions: questionsRaw.filter((q) => q && typeof q === "object")
  };
}
function normalizeEvent(raw, fallbackId) {
  const e = raw;
  const text = str(e?.text);
  if (!e || !text) return null;
  return {
    id: str(e.id) || fallbackId,
    groupId: str(e.groupId),
    kind: str(e.kind) || "peer_message",
    fromAgentId: str(e.fromAgentId) || str(e.from),
    toAgentId: str(e.toAgentId) || str(e.to),
    text: text.slice(0, MESSAGE_MAX),
    generation: num(e.generation),
    createdAt: str(e.createdAt)
  };
}
function normalizeSnapshot(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const solo = (Array.isArray(p.soloAgents) ? p.soloAgents : []).map(normalizeAgent).filter((a) => a !== null);
  const topAgents = (Array.isArray(p.agents) ? p.agents : []).map(normalizeAgent).filter((a) => a !== null);
  const byId = /* @__PURE__ */ new Map();
  for (const a of [...topAgents, ...solo]) byId.set(a.agentId, a);
  const groups = (Array.isArray(p.groups) ? p.groups : []).map((g) => normalizeGroup(g, byId)).filter((g) => g !== null);
  for (const g of groups) for (const m of g.members) if (!byId.has(m.agentId)) byId.set(m.agentId, m);
  const grouped = new Set(groups.flatMap((g) => g.memberAgentIds));
  const soloAgents = (solo.length ? solo : topAgents.filter((a) => !grouped.has(a.agentId) && !a.groupId)).filter((a) => !a.terminalState);
  for (const a of soloAgents) byId.set(a.agentId, a);
  const agents = [...byId.values()];
  const pendingInteractions = (Array.isArray(p.pendingInteractions) ? p.pendingInteractions : []).map(normalizePending).filter((x) => x !== null);
  const countsRaw = p.counts && typeof p.counts === "object" ? p.counts : {};
  return {
    revision: num(p.revision),
    groups,
    soloAgents,
    agents,
    pendingInteractions,
    counts: {
      running: Number.isFinite(Number(countsRaw.running)) && countsRaw.running !== void 0 ? num(countsRaw.running) : agents.filter((a) => !a.terminalState && (a.status === "running" || a.status === "waiting_approval" || a.status === "waiting_lease")).length,
      pendingInteractions: Number.isFinite(Number(countsRaw.pendingInteractions)) && countsRaw.pendingInteractions !== void 0 ? num(countsRaw.pendingInteractions) : pendingInteractions.length
    }
  };
}
function normalizeEventsPage(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const list = Array.isArray(p.events) ? p.events : Array.isArray(p.messages) ? p.messages : Array.isArray(p.items) ? p.items : [];
  const events = list.map((e, i) => normalizeEvent(e, `ev-${i}-${str(e?.createdAt)}`)).filter((e) => e !== null);
  const nextCursor = str(p.nextCursor) || str(p.next_cursor) || str(p.cursor) || null;
  return { events, nextCursor: nextCursor && nextCursor !== "null" ? nextCursor : null };
}
function mergeEvents(existing, fresh) {
  const byId = /* @__PURE__ */ new Map();
  for (const e of existing) byId.set(e.id, e);
  for (const e of fresh) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    const na = Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER;
    const nb = Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER;
    return na !== nb ? na - nb : a.id.localeCompare(b.id);
  });
}
function filterPending(items, scope, groupId) {
  if (scope === "global") return items;
  if (!groupId) return [];
  return items.filter((it) => it.groupId === groupId);
}
function panelAgents(snapshot, panelIds) {
  if (!snapshot) return [];
  const byId = new Map(snapshot.agents.map((a) => [a.agentId, a]));
  const out = [];
  for (const id of panelIds) {
    const a = byId.get(id);
    if (a && !out.some((x) => x.agentId === id)) out.push(a);
    if (out.length >= MAX_PANELS) break;
  }
  return out;
}
function resolveFocusedAgentId(snapshot, selectedGroupId, focusedAgentId, pendingGroupId) {
  if (!snapshot) return "";
  const firstMember = (g) => g?.members.find((m) => !m.terminalState)?.agentId || g?.members[0]?.agentId || g?.memberAgentIds[0] || "";
  if (pendingGroupId) {
    const g = snapshot.groups.find((x) => x.groupId === pendingGroupId);
    return g ? firstMember(g) : "";
  }
  const selected = selectedGroupId ? snapshot.groups.find((g) => g.groupId === selectedGroupId) || null : null;
  if (focusedAgentId && snapshot.agents.some((a) => a.agentId === focusedAgentId)) {
    if (!selected) return focusedAgentId;
    if (selected.memberAgentIds.includes(focusedAgentId)) return focusedAgentId;
    if (selected.members.some((m) => m.agentId === focusedAgentId)) return focusedAgentId;
    const agent = snapshot.agents.find((a) => a.agentId === focusedAgentId);
    const inAnyGroup = snapshot.groups.some((g) => g.memberAgentIds.includes(focusedAgentId));
    if (!inAnyGroup && !agent.groupId) return focusedAgentId;
    return firstMember(selected);
  }
  if (selected) return firstMember(selected);
  return snapshot.groups[0]?.members[0]?.agentId || snapshot.groups[0]?.memberAgentIds[0] || snapshot.soloAgents[0]?.agentId || "";
}
function resolveRightScope(snapshot, mountedSessionId, directedGroupId) {
  const mounted = str(mountedSessionId).trim();
  const mountedAgent = mounted ? snapshot.agents.find((a) => a.sessionId === mounted || a.agentId === mounted) || null : null;
  const directedId = str(directedGroupId).trim();
  if (directedId) {
    const directedGroup = snapshot.groups.find((g) => g.groupId === directedId) || null;
    if (!directedGroup) return { currentAgent: null, group: null, members: [], scope: "none", directed: true };
    const inGroup = mountedAgent && directedGroup.memberAgentIds.includes(mountedAgent.agentId) ? mountedAgent : null;
    return { currentAgent: inGroup, group: directedGroup, members: directedGroup.members, scope: "group", directed: true };
  }
  const currentAgent = mountedAgent;
  if (!currentAgent) return { currentAgent: null, group: null, members: [], scope: "none" };
  const group = snapshot.groups.find((g) => g.groupId === currentAgent.groupId && Boolean(currentAgent.groupId)) || snapshot.groups.find((g) => g.memberAgentIds.includes(currentAgent.agentId)) || null;
  if (group && group.members.length) return { currentAgent, group, members: group.members, scope: "group" };
  if (group) return { currentAgent, group, members: [], scope: "group" };
  const members = snapshot.agents.filter((a) => a.workspace && a.workspace === currentAgent.workspace);
  const scoped = members.length > 1 ? members : currentAgent.projectName ? snapshot.agents.filter((a) => a.projectName && a.projectName === currentAgent.projectName) : members;
  return { currentAgent, group: null, members: scoped.length ? scoped : [currentAgent], scope: "project" };
}
function collectWriteLeases(snapshot) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  const push = (lease, groupId, fallbackLabel) => {
    const key = lease.leaseId || `${lease.holderTaskId}|${lease.path}|${lease.scopeKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ lease, groupId, holderLabel: lease.holderLabel || fallbackLabel });
  };
  for (const g of snapshot.groups) {
    for (const lease of g.writeLeases || []) push(lease, g.groupId, lease.holderTaskId);
    for (const m of g.members) {
      if (m.terminalState) continue;
      for (const lease of m.writeLeases || []) push(lease, g.groupId, agentLabel(m));
    }
  }
  for (const a of snapshot.soloAgents) {
    for (const lease of a.writeLeases || []) push(lease, a.groupId || "", agentLabel(a));
  }
  return out;
}
function collectLeaseConflicts(snapshot) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const a of snapshot.agents) {
    if (a.terminalState || !a.leaseConflict?.path || seen.has(a.agentId)) continue;
    seen.add(a.agentId);
    out.push({ agent: a, conflict: a.leaseConflict });
  }
  return out;
}
function collectQueuedAgents(snapshot) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const a of snapshot.agents) {
    if (a.terminalState || seen.has(a.agentId)) continue;
    if (a.waitingReason === "queued" || a.queuePosition !== void 0 || a.status === "queued") {
      seen.add(a.agentId);
      out.push(a);
    }
  }
  return out.sort((x, y) => {
    const px = x.queuePosition !== void 0 ? x.queuePosition : Number.MAX_SAFE_INTEGER;
    const py = y.queuePosition !== void 0 ? y.queuePosition : Number.MAX_SAFE_INTEGER;
    return px !== py ? px - py : x.agentId.localeCompare(y.agentId);
  });
}
function availableAgentActions(agent) {
  if (agent.availableActions !== void 0) return agent.availableActions;
  if (agent.terminalState) return ["retry"];
  if (agent.status === "error") return ["retry", "cancel"];
  if (agent.status === "running") return ["steer", "pause", "cancel"];
  if (agent.status === "waiting_approval" || agent.status === "waiting_lease" || agent.waitingReason) return ["steer", "resume", "cancel"];
  return ["resume", "retry"];
}
function buildAgentActionBody(action, text) {
  if (!AGENT_ACTIONS.includes(action)) return null;
  const body = { action };
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed) body.text = trimmed.slice(0, MESSAGE_MAX);
  return body;
}
async function performAgentAction(agentId, action, text) {
  const body = buildAgentActionBody(action, text);
  if (!body) return { ok: false, unsupported: false, message: "\u4ECB\u5165\u52A8\u4F5C\u65E0\u6548" };
  if (body.action === "steer" && !body.text) return { ok: false, unsupported: false, message: "\u5F15\u5BFC\uFF08steer\uFF09\u9700\u8981\u5148\u586B\u5199\u8BF4\u660E" };
  try {
    await withTimeout(
      huddleApi("POST", "agents/" + encodeURIComponent(agentId) + "/action", body),
      REQUEST_TIMEOUT_MS
    );
    return { ok: true, unsupported: false, message: `\u5DF2\u6267\u884C${agentActionLabel(body.action)}` };
  } catch (e) {
    const raw = String(e?.message || e || "");
    const unsupported = /501|agent_action_not_supported|尚未配置|not supported/i.test(raw);
    return {
      ok: false,
      unsupported,
      message: unsupported ? `\u5BBF\u4E3B\u5C1A\u672A\u63A5\u901A\u4ECB\u5165\u52A8\u4F5C\uFF08501\uFF09\uFF1A${raw.slice(0, 200) || "agent_action_not_supported"}` : errorText(e)
    };
  }
}
function subscribeHuddleStream(handlers) {
  const bridge = window.dshChat;
  if (bridge && typeof bridge.huddleStreamStart === "function") {
    let stopped2 = false;
    const offEvent = bridge.onHuddleStreamEvent?.((raw) => {
      if (stopped2) return;
      try {
        handlers.onSnapshot(typeof raw === "string" ? JSON.parse(raw) : raw);
      } catch {
      }
    });
    const offEnd = bridge.onHuddleStreamEnd?.(() => {
      if (!stopped2) handlers.onStatus(false);
    });
    bridge.huddleStreamStart().then(() => {
      if (!stopped2) handlers.onStatus(true);
    }).catch(() => {
      if (!stopped2) handlers.onStatus(false);
    });
    return () => {
      stopped2 = true;
      try {
        offEvent?.();
      } catch {
      }
      try {
        offEnd?.();
      } catch {
      }
      bridge.huddleStreamStop?.().catch(() => {
      });
    };
  }
  const controller = new AbortController();
  let stopped = false;
  void (async () => {
    try {
      const headers = { Accept: "text/event-stream" };
      try {
        const token = window.localStorage?.getItem("cmc.token") || "";
        if (token) headers.Authorization = "Bearer " + token;
      } catch {
      }
      const response = await window.fetch("/api/console-management/huddle/stream", {
        headers,
        credentials: "same-origin",
        signal: controller.signal
      });
      const body = response.body;
      if (!response.ok || !body || typeof body.getReader !== "function") {
        throw new Error(`\u8BF7\u6C42\u5931\u8D25\uFF08${response.status}\uFF09`);
      }
      handlers.onStatus(true);
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at = buffer.indexOf("\n\n");
        while (at >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data:")) {
              try {
                handlers.onSnapshot(JSON.parse(line.slice(5).trim()));
              } catch {
              }
            }
          }
          at = buffer.indexOf("\n\n");
        }
        if (stopped) break;
      }
      if (!stopped) handlers.onStatus(false);
    } catch {
      if (!stopped) handlers.onStatus(false);
    }
  })();
  return () => {
    stopped = true;
    controller.abort();
  };
}

// plugins-src/@cmc/huddle/src/live-progress.ts
function tailEntryForEvent(raw) {
  const e = raw && typeof raw === "object" ? raw : {};
  const type = str(e.type);
  if (type === "message.delta" || type === "tool.output") return null;
  let text = "";
  if (type === "file.changed") {
    const files = Array.isArray(e.files) ? e.files.map((f) => str(f)).filter(Boolean) : [];
    text = files.length ? "\u6539 " + files.join(", ") : "";
  } else if (type === "tool.started") {
    text = [str(e.toolName || e.name || e.title), str(e.detail)].filter(Boolean).join(" ");
  } else if (type === "user.message") {
    text = "\u4F60\uFF1A" + str(e.text || e.message);
  } else {
    text = str(e.text || e.message || e.detail || e.title || e.output);
  }
  if (/项目目录[:：]/.test(text) && /本轮权限（父会话实际授予）/.test(text)) return null;
  text = text.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text) return null;
  return { id: str(e.eventId || e.id), text };
}
function tailEntries(events) {
  const list = Array.isArray(events) ? events : [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const raw of list) {
    const entry = tailEntryForEvent(raw);
    if (!entry) continue;
    if (entry.id) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
    }
    out.push(entry);
  }
  return out;
}
function tailLines(events) {
  return tailEntries(events).slice(-4).map((e) => e.text);
}
var LIVE_PLACEHOLDER_RE = /^(处理中|正在处理|正在思考|思考中|thinking|processing|working)[.…]*$/i;
var LIVE_SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,}|(api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*\S{4,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
function cleanLiveProgressText(raw) {
  let text = str(raw);
  if (!text.trim()) return "";
  if (text.includes("```")) {
    text = text.replace(/```[\s\S]*?```/g, " ");
    if (!text.trim()) return "";
  }
  if (LIVE_SECRET_RE.test(text)) return "";
  if (/本轮权限（父会话实际授予）/.test(text) && /项目目录[:：]/.test(text)) return "";
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !isDispatchTemplateLine(l) && !LIVE_SECRET_RE.test(l) && !LIVE_PLACEHOLDER_RE.test(l));
  const joined = lines.join(" ").replace(/`/g, "").replace(/\s+/g, " ").trim();
  if (!joined || LIVE_SECRET_RE.test(joined) || LIVE_PLACEHOLDER_RE.test(joined)) return "";
  return joined.length > 360 ? "\u2026" + joined.slice(-359) : joined;
}
function liveFileTargets(e) {
  const out = [];
  const pushRaw = (v) => {
    const s = typeof v === "string" ? v.trim() : v && typeof v === "object" ? str(v.path) || str(v.file) || str(v.name) : "";
    if (!s) return;
    const base = s.split(/[\\/]/).filter(Boolean).pop() || s;
    if (base && !out.includes(base)) out.push(base);
  };
  const input = e.input && typeof e.input === "object" ? e.input : {};
  const args = e.args && typeof e.args === "object" ? e.args : {};
  for (const key of ["files", "filePaths", "paths"]) {
    if (Array.isArray(e[key])) for (const f of e[key]) pushRaw(f);
  }
  for (const src of [e, input, args]) {
    for (const key of ["path", "file", "filePath", "filepath", "target"]) pushRaw(src[key]);
    if (Array.isArray(src.files)) for (const f of src.files) pushRaw(f);
  }
  return out.slice(0, 6);
}
var LIVE_TOOL_ACTION_LABELS = {
  read: "\u8BFB\u53D6",
  edit: "\u7F16\u8F91",
  write: "\u5199\u5165",
  apply_patch: "\u7F16\u8F91",
  patch: "\u7F16\u8F91",
  str_replace: "\u7F16\u8F91",
  exec_command: "\u6267\u884C\u547D\u4EE4",
  write_stdin: "\u7B49\u5F85\u547D\u4EE4\u8F93\u51FA",
  view_image: "\u67E5\u770B\u56FE\u7247",
  bash: "\u6267\u884C\u547D\u4EE4",
  exec: "\u6267\u884C\u547D\u4EE4",
  shell: "\u6267\u884C\u547D\u4EE4",
  run: "\u6267\u884C\u547D\u4EE4",
  grep: "\u641C\u7D22",
  search: "\u641C\u7D22",
  glob: "\u67E5\u627E\u6587\u4EF6",
  list: "\u5217\u51FA",
  ls: "\u5217\u51FA",
  webfetch: "\u83B7\u53D6",
  fetch: "\u83B7\u53D6",
  websearch: "\u641C\u7D22",
  todowrite: "\u66F4\u65B0\u8BA1\u5212",
  todo: "\u66F4\u65B0\u8BA1\u5212",
  task: "\u8C03\u7528\u5B50\u4EFB\u52A1"
};
function liveToolActionLabel(toolName) {
  const seg = (toolName.split(/[.:/]/).pop() || toolName).trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (LIVE_TOOL_ACTION_LABELS[seg]) return LIVE_TOOL_ACTION_LABELS[seg];
  const clean = toolName.trim().replace(/\s+/g, " ").slice(0, 32);
  return clean ? `\u5DE5\u5177 ${clean}` : "\u6267\u884C\u5DE5\u5177";
}
function liveEventAt(e) {
  const raw = e.updatedAt ?? e.createdAt ?? e.timestamp ?? e.time ?? e.at;
  if (typeof raw === "number" && Number.isFinite(raw)) return new Date(raw).toISOString();
  return str(raw);
}
function liveStepsFromEvent(raw, acc) {
  const e = raw && typeof raw === "object" ? raw : {};
  const type = str(e.type);
  if (!type) return [];
  const at = liveEventAt(e);
  const phase = str(e.phase).toLowerCase();
  const role = str(e.role).toLowerCase();
  const itemKey = str(e.itemId) || str(e.callId) || str(e.toolCallId) || str(e.messageId) || str(e.id) || str(e.eventId);
  if (type === "turn.started" || type === "turn.completed") return [];
  if (type === "message.delta") {
    if (role === "system" || role === "user") return [];
    if (phase && phase !== "commentary") return [];
    const key = itemKey || "current";
    const chunk = str(e.delta) || str(e.text) || str(e.content);
    const prev = acc.get(key) || "";
    let combined = prev;
    if (chunk) {
      if (e.textSnapshot === true || e.textComplete === true || prev && chunk.startsWith(prev)) combined = chunk;
      else if (prev && prev.startsWith(chunk)) combined = prev;
      else combined = prev + chunk;
      acc.set(key, combined.slice(-2048));
    }
    const report = /^\s*进展[:：]\s*([^\r\n]+)/.exec(combined);
    const text = report ? cleanLiveProgressText(report[1]).slice(0, 120) : "";
    return text ? [{ id: "msg:" + key, kind: "progress", text, state: "info", at }] : [];
  }
  if (type === "plan.updated") {
    const arrRaw = [e.plan, e.steps, e.items, e.tasks].find((v) => Array.isArray(v));
    const out = [];
    const currentIndex = typeof e.currentStepIndex === "number" ? e.currentStepIndex : typeof e.activeStepIndex === "number" ? e.activeStepIndex : -1;
    if (arrRaw) {
      arrRaw.forEach((item, i) => {
        const o = item && typeof item === "object" ? item : {};
        const text2 = cleanLiveProgressText(str(o.text) || str(o.title) || str(o.content) || str(o.step) || (typeof item === "string" ? item : ""));
        if (!text2) return;
        const st = str(o.status || o.state).toLowerCase();
        if (["completed", "complete", "done", "finished"].includes(st)) {
          out.push({ id: "plan-done:" + text2, kind: "plan", text: text2, state: "done", at });
        } else if (["in_progress", "running", "current", "active", "doing"].includes(st) || i === currentIndex) {
          out.push({ id: "plan-current", kind: "plan", text: text2, state: "running", at });
        }
      });
      return out;
    }
    const activeLine = /^(?:进行中\s*|[-*]\s*\[[\/~]\]\s*)(.+)$/m.exec(str(e.text));
    const text = cleanLiveProgressText(str(e.currentStep) || str(e.activeStep) || activeLine?.[1]);
    return text ? [{ id: "plan-current", kind: "plan", text, state: "running", at }] : [];
  }
  if (type === "tool.started" || type === "tool.completed" || type === "tool.failed" || type === "tool.cancelled" || type === "tool.canceled") {
    const toolName = str(e.toolName) || str(e.name) || str(e.tool) || str(e.title);
    const targets = liveFileTargets(e);
    const action = liveToolActionLabel(toolName);
    const text = targets.length ? `${action} ${targets[0]}${targets.length > 1 ? ` \u7B49 ${targets.length} \u4E2A\u6587\u4EF6` : ""}` : action;
    const key = itemKey || `${toolName}|${targets[0] || ""}`;
    const st = str(e.status || e.state || e.result).toLowerCase();
    let state = "running";
    if (type === "tool.failed" || type === "tool.completed" && (["error", "failed", "failure"].includes(st) || e.ok === false || Boolean(e.error))) {
      state = "failed";
    } else if (type === "tool.cancelled" || type === "tool.canceled" || type === "tool.completed" && ["cancelled", "canceled", "aborted"].includes(st)) {
      state = "cancelled";
    } else if (type === "tool.completed") {
      state = "done";
    }
    return [{ id: "tool:" + key, kind: "tool", text, state, at }];
  }
  if (type === "file.changed") {
    const targets = liveFileTargets(e);
    if (!targets.length) return [];
    const text = targets.length > 2 ? `\u6539 ${targets[0]}\u3001${targets[1]} \u7B49 ${targets.length} \u4E2A\u6587\u4EF6` : `\u6539 ${targets.join("\u3001")}`;
    return [{ id: "file:" + (str(e.eventId) || str(e.id) || `${targets.join(",")}|${at}`), kind: "file", text, state: "done", at }];
  }
  if (["message.completed", "message.done", "assistant.message", "final_answer", "message.final"].includes(type) || phase === "final_answer") {
    acc.delete(itemKey || "current");
  }
  return [];
}
function mergeLiveSteps(prev, incoming) {
  if (!incoming.length) return prev;
  let seq = prev.reduce((m, s) => Math.max(m, s.seq || 0), 0);
  const byId = /* @__PURE__ */ new Map();
  for (const s of prev) byId.set(s.id, s);
  for (const s of incoming) {
    seq += 1;
    const prevStep = byId.get(s.id);
    if (prevStep && Date.parse(prevStep.at) > Date.parse(s.at)) continue;
    const text = prevStep && s.kind === "tool" && (s.text === "\u6267\u884C\u5DE5\u5177" || prevStep.text.startsWith(s.text)) ? prevStep.text : s.text;
    byId.set(s.id, { ...s, text, seq });
  }
  const stamp = (s) => {
    const t = Date.parse(s.at);
    return Number.isFinite(t) ? t : 0;
  };
  const deduped = /* @__PURE__ */ new Map();
  for (const s of [...byId.values()].sort((a, b) => stamp(a) - stamp(b) || (a.seq || 0) - (b.seq || 0))) {
    const key = s.state + ":" + s.text;
    const terminal = s.state === "done" || s.state === "failed" || s.state === "cancelled";
    if (terminal) deduped.delete(key);
    deduped.set(terminal ? key : s.id, s);
  }
  return [...deduped.values()].sort((a, b) => stamp(b) - stamp(a) || (b.seq || 0) - (a.seq || 0)).slice(0, 40);
}
function normalizeChanges(events) {
  const list = Array.isArray(events) ? events : [];
  const byPath = /* @__PURE__ */ new Map();
  for (const raw of list) {
    const e = raw && typeof raw === "object" ? raw : {};
    const paths = Array.isArray(e.files) ? e.files.map((f) => str(f)).filter(Boolean) : [];
    if (!paths.length) continue;
    const change = {
      path: "",
      eventId: str(e.eventId),
      groupId: str(e.activityGroupId),
      diff: str(e.diff)
    };
    for (const p of paths) {
      const existing = byPath.get(p);
      if (!existing || !existing.diff && change.diff) byPath.set(p, { ...change, path: p });
    }
  }
  return [...byPath.values()];
}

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

// plugins-src/@cmc/huddle/src/live-progress-view.tsx
var React = __toESM(require("react"), 1);
var import_jsx_runtime = require("react/jsx-runtime");
var activeTailStreams = /* @__PURE__ */ new Map();
var MAX_ACTIVE_TAIL_STREAMS = 4;
function subscribeOnDemandTail(sessionId, onEvent) {
  if (typeof EventSource !== "function") return () => {
  };
  let entry = activeTailStreams.get(sessionId);
  if (!entry) {
    if (activeTailStreams.size >= MAX_ACTIVE_TAIL_STREAMS) return () => {
    };
    let es = null;
    try {
      es = new EventSource(`/api/threads/${encodeURIComponent(sessionId)}/stream`);
    } catch {
      es = null;
    }
    entry = { refs: 0, es, listeners: /* @__PURE__ */ new Set() };
    if (es) {
      es.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data);
          for (const listener of entry.listeners) listener(parsed);
        } catch {
        }
      };
    }
    activeTailStreams.set(sessionId, entry);
  }
  entry.refs += 1;
  entry.listeners.add(onEvent);
  return () => {
    const current = activeTailStreams.get(sessionId);
    if (!current) return;
    current.listeners.delete(onEvent);
    current.refs -= 1;
    if (current.refs <= 0) {
      current.es?.close();
      activeTailStreams.delete(sessionId);
    }
  };
}
function PanelTail({ sessionId }) {
  const [entries, setEntries] = React.useState([]);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let cancelled = false;
    let unsubscribeTap;
    let unsubscribeStream;
    const merge = (incoming) => {
      if (cancelled || !incoming.length) return;
      setEntries((prev) => {
        const byKey = /* @__PURE__ */ new Map();
        for (const en of prev) byKey.set(en.id || en.text, en);
        for (const en of incoming) byKey.set(en.id || en.text, en);
        return [...byKey.values()].slice(-6);
      });
    };
    const load = async () => {
      try {
        const payload = await withTimeout(
          huddleApi(
            "GET",
            `/api/threads/${encodeURIComponent(sessionId)}/events?turns=1&activityDetails=per-event`
          ),
          REQUEST_TIMEOUT_MS
        );
        if (cancelled) return;
        merge(tailEntries(payload?.events));
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    const tail = hostBus().sessionTail;
    const subscribe = () => {
      if (!unsubscribeTap && tail && typeof tail.subscribe === "function") {
        try {
          unsubscribeTap = tail.subscribe(sessionId, (ev) => {
            if (cancelled) return;
            const entry = tailEntryForEvent(ev);
            if (entry) merge([entry]);
            setFailed(false);
          });
          if (typeof tail.snapshot === "function") {
            merge(tailEntries(tail.snapshot(sessionId)));
          }
        } catch {
          unsubscribeTap = void 0;
        }
      }
      if (!unsubscribeStream && !document.hidden) {
        unsubscribeStream = subscribeOnDemandTail(sessionId, (ev) => {
          if (cancelled) return;
          const entry = tailEntryForEvent(ev);
          if (entry) merge([entry]);
          setFailed(false);
        });
      }
    };
    const release = () => {
      unsubscribeTap?.();
      unsubscribeTap = void 0;
      unsubscribeStream?.();
      unsubscribeStream = void 0;
    };
    void load();
    subscribe();
    const onVisibility = () => {
      if (document.hidden) release();
      else {
        void load();
        subscribe();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      release();
    };
  }, [sessionId]);
  const lines = Array.isArray(entries) ? entries : [];
  if (failed && !lines.length) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "\u4F1A\u8BDD\u5C3E\u90E8\u6D3B\u52A8\u8BFB\u53D6\u5931\u8D25\uFF08\u7F51\u5173\u79BB\u7EBF\u65F6\u4E0D\u53EF\u7528\uFF09\u3002" });
  if (!lines.length) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "\u6682\u65E0\u5C3E\u90E8\u6D3B\u52A8\u3002" });
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { children: lines.map((line, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, display: "block", margin: "2px 0" }, children: line.text }, line.id || i)) });
}
function DetailLiveProgress({ agent }) {
  const sessionId = isRealSession(agent) ? agent.sessionId : "";
  const [steps, setSteps] = React.useState([]);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    setSteps([]);
    setFailed(false);
    if (!sessionId) return void 0;
    let cancelled = false;
    let unsubscribe;
    const acc = /* @__PURE__ */ new Map();
    const processed = /* @__PURE__ */ new Set();
    let generation = 0;
    let ignoreBefore = 0;
    const atMs = (v) => {
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : 0;
    };
    const mergeRaw = (raw) => {
      if (cancelled) return;
      const e = raw && typeof raw === "object" ? raw : {};
      if (str(e.threadId) && e.threadId !== sessionId) return;
      const eventKey = str(e.eventId) ? `${str(e.type)}:${str(e.eventId)}` : "";
      if (eventKey) {
        if (processed.has(eventKey)) return;
        processed.add(eventKey);
        if (processed.size > 512) processed.delete(processed.values().next().value);
      }
      const rawType = str(e.type);
      if (rawType === "turn.started") {
        generation += 1;
        acc.clear();
        const t = atMs(liveEventAt(e));
        if (t) ignoreBefore = t;
        setSteps([]);
        return;
      }
      if (rawType === "turn.completed") {
        generation += 1;
        acc.clear();
        const doneAt = liveEventAt(e);
        const t = atMs(doneAt);
        if (t) ignoreBefore = t;
        setSteps((prev) => prev.map((s) => s.state === "running" ? { ...s, state: "done", at: s.at || doneAt } : s));
        return;
      }
      const incoming = liveStepsFromEvent(raw, acc).filter((s) => {
        const t = atMs(s.at);
        return !ignoreBefore || !t || t >= ignoreBefore;
      });
      if (incoming.length) setSteps((prev) => mergeLiveSteps(prev, incoming));
    };
    const mergeList = (events) => {
      if (Array.isArray(events)) for (const ev of events) mergeRaw(ev);
    };
    const applyTapSnapshot = () => {
      const tail = hostBus().sessionTail;
      if (tail && typeof tail.snapshot === "function") {
        try {
          mergeList(tail.snapshot(sessionId));
        } catch {
        }
      }
    };
    const subscribeTap = () => {
      if (unsubscribe) return;
      const tail = hostBus().sessionTail;
      if (!tail || typeof tail.subscribe !== "function") return;
      try {
        unsubscribe = tail.subscribe(sessionId, mergeRaw);
      } catch {
        unsubscribe = void 0;
      }
    };
    const releaseTap = () => {
      unsubscribe?.();
      unsubscribe = void 0;
    };
    const fetchGeneration = generation;
    void (async () => {
      try {
        const payload = await withTimeout(
          huddleApi(
            "GET",
            `/api/threads/${encodeURIComponent(sessionId)}/events?turns=1&activityDetails=per-event`
          ),
          REQUEST_TIMEOUT_MS
        );
        if (cancelled) return;
        if (fetchGeneration !== generation) return;
        const list2 = Array.isArray(payload) ? payload : payload?.events ?? payload?.items ?? payload?.messages;
        mergeList(list2);
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled && fetchGeneration === generation) applyTapSnapshot();
      }
    })();
    subscribeTap();
    const onVisibility = () => {
      if (document.hidden) releaseTap();
      else {
        subscribeTap();
        applyTapSnapshot();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      releaseTap();
    };
  }, [sessionId]);
  const list = Array.isArray(steps) ? steps : [];
  const ended = Boolean(agent.terminalState) || agent.status === "idle";
  const snapshot = progressActivityEntry(agent);
  const live = list.find((s) => s.kind === "progress" || s.kind === "plan" && s.state === "running");
  const serverDoing = agentServerDoingText(agent);
  const serverAt = serverDoing ? agentRecentActivities(agent).find((e) => meaningfulActivityText(e) === serverDoing)?.updatedAt || "" : "";
  const serverCurrent = serverDoing ? { text: serverDoing, at: serverAt, id: "server-doing", kind: "progress" } : null;
  const snapshotCurrent = snapshot ? { text: meaningfulActivityText(snapshot), at: snapshot.updatedAt, id: "snapshot", kind: "progress" } : null;
  const liveNewer = Boolean(live && serverDoing && activityFeedTimeMs(live.at) > activityFeedTimeMs(agent.updatedAt));
  const current = liveNewer ? live : serverCurrent || (snapshot && snapshotCurrent && (!live || activityFeedTimeMs(snapshot.updatedAt) >= activityFeedTimeMs(live.at)) ? snapshotCurrent : live);
  const recent = toolActivityEntry(agent);
  const running = !ended && list.find((s) => s.kind === "tool" && s.state === "running" && !isGenericActivityLabel(s.text));
  const runningTool = running || (!ended && recent?.status === "running" ? { text: recent.label, at: recent.updatedAt } : null);
  const doneSteps = list.filter((s) => (s.state === "done" || s.state === "failed" || s.state === "cancelled") && s.id !== current?.id && s.text !== current?.text).slice(0, 3);
  const fallbackAction = !current && !runningTool && !doneSteps.length && recent ? meaningfulActivityText(recent) : "";
  const fallbackTime = timeTextSec(recent?.updatedAt || "");
  const currentMeta = current ? [current.id === "server-doing" ? agentDoingSourceLabel(agent) : current.kind === "plan" && !ended ? "\u5F53\u524D\u6B65\u9AA4" : "\u6700\u8FD1\u4E0A\u62A5", timeTextSec(current.at)].filter(Boolean).join(" \xB7 ") : "";
  const assignment = !current && !ended ? extractTaskTitle(agent.currentTask).slice(0, 120) : "";
  const heading = current ? ended ? "\u6700\u540E\u8FDB\u5C55" : "\u5F53\u524D\u5DE5\u4F5C" : assignment ? "\u5206\u914D\u4EFB\u52A1" : "\u6700\u8FD1\u52A8\u4F5C";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { "aria-label": "\u5F53\u524D\u8FDB\u5C55", style: { marginTop: "8px", minWidth: "0" }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { ...styles.sectionTitle, margin: "8px 0 2px" }, children: heading }),
    current ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { fontSize: "14px", lineHeight: "20px", fontWeight: 600, margin: "2px 0", overflowWrap: "anywhere" }, children: current.text }),
      currentMeta ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: currentMeta }) : null
    ] }) : assignment ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { margin: "2px 0", overflowWrap: "anywhere" }, children: assignment }) : runningTool || doneSteps.length ? null : fallbackAction ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: fallbackAction }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
        ["\u6700\u8FD1\u52A8\u4F5C", fallbackTime].filter(Boolean).join(" \xB7 "),
        failed ? " \xB7 \u5B9E\u65F6\u5C3E\u90E8\u8BFB\u53D6\u5931\u8D25" : ""
      ] })
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [agentStatusText(agent), failed ? "\u6682\u65E0\u5B9E\u65F6\u8FDB\u5C55\uFF08\u4F1A\u8BDD\u5C3E\u90E8\u8BFB\u53D6\u5931\u8D25\uFF09" : "\u6682\u65E0\u5B9E\u65F6\u8FDB\u5C55"].join(" \xB7 ") }),
    runningTool && runningTool.text !== current?.text ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
      "\u6B63\u5728\u6267\u884C\uFF1A",
      runningTool.text,
      timeTextSec(runningTool.at) ? ` \xB7 ${timeTextSec(runningTool.at)}` : ""
    ] }) : null,
    doneSteps.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { marginTop: "6px" }, children: [
      current || assignment ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: "\u6700\u8FD1\u52A8\u4F5C" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("ul", { style: { margin: 0, paddingLeft: "18px" }, children: doneSteps.map((s) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("li", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
        s.text,
        " \xB7 ",
        s.state === "failed" ? "\u5DF2\u5931\u8D25" : s.state === "cancelled" ? "\u5DF2\u53D6\u6D88" : "\u5DF2\u5B8C\u6210",
        timeTextSec(s.at) ? ` \xB7 ${timeTextSec(s.at)}` : ""
      ] }, s.id)) })
    ] }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/commands.ts
var RIGHT_SEEN_KEY_PREFIX = "cmc-huddle-right-seen:";
var EVENTS_POLL_MS = 8e3;
function readRightSeenCursor(groupId) {
  if (!groupId) return null;
  try {
    const raw = window.localStorage?.getItem(RIGHT_SEEN_KEY_PREFIX + groupId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const id = str(parsed.id);
    const createdAt = str(parsed.createdAt);
    return id && createdAt ? { id, createdAt } : null;
  } catch {
    return null;
  }
}
function writeRightSeenCursor(groupId, cursor) {
  if (!groupId || !cursor) return;
  try {
    window.localStorage?.setItem(RIGHT_SEEN_KEY_PREFIX + groupId, JSON.stringify(cursor));
  } catch {
  }
}
function latestEventCursor(events) {
  let best = null;
  for (const e of events) {
    if (!best || e.createdAt > best.createdAt || e.createdAt === best.createdAt && e.id > best.id) best = e;
  }
  return best ? { id: best.id, createdAt: best.createdAt } : null;
}
function countUnreadRightEvents(events, cursor, currentAgentId) {
  if (!cursor || !currentAgentId) return 0;
  let count = 0;
  for (const e of events) {
    const after = e.createdAt !== cursor.createdAt ? e.createdAt > cursor.createdAt : e.id > cursor.id;
    if (!after) continue;
    if (e.fromAgentId && e.fromAgentId === currentAgentId) continue;
    if (e.toAgentId && e.toAgentId !== currentAgentId) continue;
    count += 1;
  }
  return count;
}
function resolveDirectTarget(snapshot, rawTarget) {
  const token = rawTarget.trim();
  if (!token) throw new Error("\u76EE\u6807\u4E0D\u80FD\u4E3A\u7A7A");
  const solo = snapshot.soloAgents.filter((agent) => !agent.terminalState);
  const byId = solo.filter((agent) => agent.agentId === token || agent.sessionId && agent.sessionId === token);
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) throw new Error("\u76EE\u6807\u7F16\u53F7\u4E0D\u552F\u4E00\uFF0C\u8BF7\u4F7F\u7528\u4F1A\u8BDD\u7F16\u53F7");
  const lower = token.toLowerCase();
  const byName = solo.filter((agent) => (agent.name || "").trim().toLowerCase() === lower);
  const soloIds = new Set(solo.flatMap((agent) => [agent.agentId, agent.sessionId].filter(Boolean)));
  const groupedNodes = [...snapshot.groups.flatMap((group) => group.members), ...snapshot.agents].filter((agent) => !agent.terminalState && !soloIds.has(agent.agentId) && !(agent.sessionId && soloIds.has(agent.sessionId)));
  if (byName.length === 1 && !groupedNodes.some((agent) => (agent.name || "").trim().toLowerCase() === lower)) return byName[0];
  if (byName.length > 0) throw new Error("\u76EE\u6807\u540D\u79F0\u4E0D\u552F\u4E00\uFF0C\u8BF7\u4F7F\u7528 Agent \u7F16\u53F7");
  const grouped = groupedNodes.some((agent) => agent.agentId === token || agent.sessionId && agent.sessionId === token || (agent.name || "").trim().toLowerCase() === lower);
  if (grouped) throw new Error("\u76EE\u6807\u5C5E\u4E8E\u534F\u4F5C\u7EC4\uFF0C\u8BF7\u5728\u7EC4\u5185\u4F7F\u7528 /huddle");
  throw new Error(`\u672A\u627E\u5230\u65E0\u7EC4\u4E3B\u4F1A\u8BDD\uFF1A${token}`);
}
function parseCommand(raw) {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith("/huddle")) {
    const m = text.match(/^\/huddle\s+@(\S+)\s+([\s\S]+)$/);
    if (!m) return { kind: "invalid", reason: "\u7528\u6CD5\uFF1A/huddle @\u76EE\u6807 \u6D88\u606F" };
    const body = m[2].trim();
    if (!body) return { kind: "invalid", reason: "/huddle \u7684\u6D88\u606F\u4E0D\u80FD\u4E3A\u7A7A" };
    return { kind: "huddle", toAgentId: m[1], text: body.slice(0, MESSAGE_MAX) };
  }
  if (text.startsWith("/delegate")) {
    const m = text.match(/^\/delegate\s+(\S+)\s+([\s\S]+)$/);
    if (!m) return { kind: "invalid", reason: "\u7528\u6CD5\uFF1A/delegate harness/model \u4EFB\u52A1" };
    if (!m[1].includes("/")) return { kind: "invalid", reason: "delegate \u76EE\u6807\u8BF7\u5199\u6210 harness/model" };
    const body = m[2].trim();
    if (!body) return { kind: "invalid", reason: "/delegate \u7684\u4EFB\u52A1\u4E0D\u80FD\u4E3A\u7A7A" };
    return { kind: "delegate", model: m[1], text: body };
  }
  if (text.startsWith("/")) return { kind: "invalid", reason: "\u672A\u77E5\u547D\u4EE4\uFF0C\u4EC5\u652F\u6301 /huddle \u4E0E /delegate" };
  return { kind: "message", text: text.slice(0, MESSAGE_MAX) };
}
function parseComposerCommand(line) {
  const text = line.trim();
  if (text.startsWith("/huddle")) {
    const m = text.match(/^\/huddle\s+@(\S+)\s+([\s\S]+)$/);
    if (!m || !m[2].trim()) return null;
    return { kind: "huddle", toAgentId: m[1], text: m[2].trim().slice(0, MESSAGE_MAX) };
  }
  if (text.startsWith("/delegate")) {
    const m = text.match(/^\/delegate\s+(\S+)\s+([\s\S]+)$/);
    if (!m || !m[1].includes("/") || !m[2].trim()) return null;
    return { kind: "delegate", model: m[1], text: m[2].trim() };
  }
  return null;
}
function wrapAnswers(answers) {
  const out = {};
  for (const [key, value] of Object.entries(answers)) out[key] = { answers: [value] };
  return out;
}
function receiptText(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const message = p.message && typeof p.message === "object" ? p.message : {};
  const state = str(message.state) || str(p.state);
  return state ? "\u5DF2\u6392\u961F\uFF08" + state + "\uFF09" : "\u5DF2\u53D1\u9001";
}
var composerCardStore = [];
function pushComposerCard(card) {
  const full = { ...card, id: newRequestId("cmc-huddle-composer-card") };
  composerCardStore.unshift(full);
  if (composerCardStore.length > 10) composerCardStore.length = 10;
  try {
    window.dispatchEvent(new CustomEvent("cmc-huddle:card"));
  } catch {
  }
  openHuddlePanel();
  return full;
}
function dismissComposerCard(id) {
  const at = composerCardStore.findIndex((c) => c.id === id);
  if (at >= 0) composerCardStore.splice(at, 1);
  try {
    window.dispatchEvent(new CustomEvent("cmc-huddle:card"));
  } catch {
  }
}
async function executeSlashCommand(sessionId, parsed) {
  const title = parsed.kind === "huddle" ? `/huddle @${parsed.toAgentId}` : `/delegate ${parsed.model}`;
  try {
    if (parsed.kind === "delegate") {
      if (!sessionId) throw new Error("\u5F53\u524D\u4F1A\u8BDD\u7F3A\u5C11\u7F16\u53F7\uFF0C\u65E0\u6CD5 delegate");
      const payload2 = await withTimeout(huddleApi("POST", "/api/cross-harness/tasks", {
        parentId: sessionId,
        model: parsed.model,
        text: parsed.text,
        clientRequestId: newRequestId("cmc-huddle-delegate")
      }), REQUEST_TIMEOUT_MS);
      return pushComposerCard({ sessionId, kind: "delegate", title, body: receiptText(payload2), status: "ok" });
    }
    const snap = normalizeSnapshot(await withTimeout(huddleApi("GET", "state"), REQUEST_TIMEOUT_MS));
    const sender = snap.agents.find((a) => a.agentId === sessionId || a.sessionId === sessionId) || null;
    const group = sender ? snap.groups.find((g) => g.groupId === sender.groupId || g.memberAgentIds.includes(sender.agentId)) || null : null;
    if (group && group.memberAgentIds.includes(parsed.toAgentId)) {
      const payload2 = await withTimeout(huddleApi("POST", "groups/" + encodeURIComponent(group.groupId) + "/message", {
        toAgentId: parsed.toAgentId,
        text: parsed.text,
        requestId: newRequestId("cmc-huddle-msg")
      }), REQUEST_TIMEOUT_MS);
      return pushComposerCard({ sessionId, kind: "huddle", title, body: receiptText(payload2), status: "ok" });
    }
    let target;
    try {
      target = resolveDirectTarget(snap, parsed.toAgentId);
    } catch (error) {
      const message = String(error?.message || error || "");
      if (!group && /属于协作组/.test(message)) {
        throw new Error("\u5F53\u524D\u4F1A\u8BDD\u4E0D\u5728\u4EFB\u4F55\u534F\u4F5C\u7EC4\u4E2D\uFF0C\u8BF7\u5148\u5728\u534F\u4F5C\u53F0\u628A\u5B83\u52A0\u5165\u7EC4\uFF08solo \u6D88\u606F\u4E0D\u80FD\u7ECF /huddle \u53D1\u51FA\uFF09");
      }
      if (group && /属于协作组|未找到无组主会话/.test(message)) {
        throw new Error(`\u76EE\u6807 ${parsed.toAgentId} \u4E0D\u5728\u5F53\u524D\u7EC4\u300C${group.title}\u300D\u5185`);
      }
      throw error;
    }
    const payload = await withTimeout(huddleApi("POST", "/api/console-management/huddle/direct-message", {
      toAgentId: target.agentId,
      text: parsed.text,
      requestId: newRequestId("cmc-huddle-msg")
    }), REQUEST_TIMEOUT_MS);
    return pushComposerCard({ sessionId, kind: "huddle", title, body: receiptText(payload), status: "ok" });
  } catch (e) {
    return pushComposerCard({ sessionId, kind: parsed.kind, title, body: errorText(e), status: "error" });
  }
}
function huddleSlashSource() {
  return {
    trigger: "/",
    name: "huddle",
    candidates: async () => [],
    onPick: () => {
    },
    matchSpace: () => void 0,
    matchClaim: async () => void 0,
    warm: () => {
    },
    matchEnter: async (session, line, signal, envelope) => {
      try {
        if (envelope && typeof envelope.attachments === "number" && envelope.attachments > 0) return void 0;
        if (signal && signal.aborted) return void 0;
        const parsed = parseComposerCommand(line);
        if (!parsed || parsed.kind !== "huddle" && parsed.kind !== "delegate") return void 0;
        await executeSlashCommand(str(session?.sessionId), parsed);
        return "handled";
      } catch {
        return "handled";
      }
    }
  };
}

// plugins-src/@cmc/huddle/src/remote-mcp.ts
var REMOTE_MCP_PAGE = 20;
var REMOTE_OPEN_TIMEOUT_MS = 6e3;
var HARNESS_SWITCH_TIMEOUT_MS = 1e4;
function normalizeRemoteMcpTasks(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const list = Array.isArray(p.tasks) ? p.tasks : [];
  const tasks = [];
  for (const raw of list) {
    const t = raw && typeof raw === "object" ? raw : {};
    const taskId = str(t.taskId);
    if (!taskId) continue;
    const rawUpdated = t.updatedAt;
    tasks.push({
      taskId,
      sessionId: str(t.sessionId) || str(t.childId),
      harness: str(t.harness),
      model: str(t.model),
      effort: str(t.effort),
      title: str(t.title),
      status: str(t.status) || "unknown",
      updatedAt: typeof rawUpdated === "number" && Number.isFinite(rawUpdated) ? new Date(rawUpdated).toISOString() : str(rawUpdated)
    });
  }
  const nextCursor = str(p.nextCursor) || str(p.next_cursor) || str(p.cursor) || null;
  return { tasks, hasMore: bool(p.hasMore), nextCursor: nextCursor && nextCursor !== "null" ? nextCursor : null };
}
async function requestRemoteMcpOpenGrant(sessionId, harness) {
  const ack = await hostBus().requestWithAck("cmc:remote-mcp-open", { sessionId, harness }, REMOTE_OPEN_TIMEOUT_MS);
  return !!ack && ack.ok === true;
}
async function openRemoteMcpSession(task) {
  const sessionId = str(task.sessionId);
  const harness = str(task.harness);
  if (!sessionId) return { ok: false, error: "\u8BE5\u4EFB\u52A1\u5C1A\u65E0\u4F1A\u8BDD\u7F16\u53F7" };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return { ok: false, error: "\u8BE5\u4F1A\u8BDD\u7F16\u53F7\u65E0\u6CD5\u6253\u5F00" };
  if (harness && currentHarnessId() !== harness) {
    try {
      hostBus().emit("cmc:harness-change", { harness });
    } catch {
      return { ok: false, error: "\u65E0\u6CD5\u5207\u6362\u52A9\u624B\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00" };
    }
    const switched = await waitForHarness(harness, HARNESS_SWITCH_TIMEOUT_MS);
    if (!switched) return { ok: false, error: harness ? `\u5207\u6362\u5230 ${harness} \u5931\u8D25\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00` : "\u5207\u6362\u52A9\u624B\u5931\u8D25\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00" };
  }
  let lastError = "navigation-not-confirmed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await requestRemoteMcpOpenGrant(sessionId, harness).catch(() => false);
    const ack = await hostBus().requestWithAck("cmc:open-session", {
      sessionId,
      harness,
      remoteMcp: true
    }, REMOTE_OPEN_TIMEOUT_MS);
    if (ack && ack.ok === true) return { ok: true };
    lastError = str(ack?.error) || lastError;
    if (attempt === 0 && harness && currentHarnessId() !== harness) {
      const switched = await waitForHarness(harness, 3e3);
      if (!switched) break;
    }
  }
  return { ok: false, error: lastError };
}

// plugins-src/@cmc/huddle/src/handoff.ts
var SOURCE_ENDED_STATUSES = /* @__PURE__ */ new Set(["idle", "completed", "settled", "done"]);
function normalizeModelCatalog(payload, snapshot) {
  const list = Array.isArray(payload?.models) ? payload.models : [];
  const byModel = /* @__PURE__ */ new Map();
  for (const raw of list) {
    const e = raw && typeof raw === "object" ? raw : {};
    const model = str(e.model);
    const dispatch = e.dispatch && typeof e.dispatch === "object" ? e.dispatch : {};
    if (!model || e.available === false || dispatch.available === false || byModel.has(model)) continue;
    const harness = str(e.harness) || model.split("::")[0] || model.split("/")[0];
    const active = snapshot?.agents.find((a) => a.model && (a.model === model || a.model.endsWith("::" + model) || model.endsWith("::" + a.model)));
    byModel.set(model, {
      model,
      harness,
      label: displayModelName(str(e.displayName) || str(e.shortName) || model),
      effort: str(e.defaultReasoningEffort) || void 0,
      activeLabel: active ? agentLabel(active) : ""
    });
  }
  return [...byModel.values()];
}
function buildHandoffBody(sourceThreadId, target, continuationText, requestId, previewHash, budgetBytes) {
  const body = { sourceThreadId, targetModel: target.model, requestId };
  const text = continuationText.trim();
  if (text) body.continuationText = text;
  if (target.effort) body.effort = target.effort;
  if (previewHash) body.previewHash = previewHash;
  if (Number.isFinite(budgetBytes) && budgetBytes && budgetBytes > 0) body.budgetBytes = budgetBytes;
  return body;
}
function normalizeSourceThreads(payload, extra) {
  const list = Array.isArray(payload?.threads) ? payload.threads : [];
  const byId = /* @__PURE__ */ new Map();
  for (const raw of list) {
    const r = raw && typeof raw === "object" ? raw : {};
    const id = str(r.id);
    if (!id || r.subagent || r.readOnly === true || str(r.source) === "cloudCodex" || byId.has(id)) continue;
    const projectPath = str(r.projectPath) || str(r.cwd);
    if (!projectPath) continue;
    const status = str(r.status);
    if (status === "running") continue;
    if (status && !SOURCE_ENDED_STATUSES.has(status)) continue;
    byId.set(id, {
      id,
      title: str(r.title) || str(r.name) || id,
      harness: str(r.harness) || str(r.agent),
      projectPath,
      projectName: projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) || "",
      status,
      updatedAt: str(r.updatedAt)
    });
  }
  const out = [...byId.values()];
  if (extra && extra.id && !byId.has(extra.id)) out.unshift(extra);
  return out;
}
function sourceOptionFromAgent(agent) {
  if (!agent || !isRealSession(agent)) return null;
  if (agent.status !== "idle") return null;
  return {
    id: agent.sessionId,
    title: agentLabel(agent),
    harness: agent.harness,
    projectPath: agent.workspace,
    projectName: agent.projectName,
    status: agent.status,
    updatedAt: agent.updatedAt
  };
}
function filterHandoffTargets(options, sourceHarness) {
  if (!sourceHarness) return options;
  return options.filter((t) => t.harness !== sourceHarness);
}
function parseHandoffPreview(payload) {
  const p = payload && typeof payload === "object" ? payload.preview : null;
  if (!p || typeof p !== "object" || typeof p.context !== "string") return null;
  return {
    context: p.context,
    selectedItemIds: Array.isArray(p.selectedItemIds) ? p.selectedItemIds.filter((v) => typeof v === "string") : [],
    omittedItemIds: Array.isArray(p.omittedItemIds) ? p.omittedItemIds.filter((v) => typeof v === "string") : [],
    omittedCount: num(p.omittedCount),
    itemCount: num(p.itemCount),
    budgetBytes: num(p.budgetBytes),
    coveredFrom: str(p.coveredFrom),
    coveredTo: str(p.coveredTo),
    previewHash: str(p.previewHash),
    sourceThreadId: str(p.sourceThreadId),
    sourceHarness: str(p.sourceHarness),
    targetModel: str(p.targetModel)
  };
}
async function fetchHandoffPreview(sourceThreadId, targetModel) {
  const payload = await withTimeout(
    huddleApi("POST", "/api/cross-harness/handoff-preview", { sourceThreadId, targetModel }),
    REQUEST_TIMEOUT_MS
  );
  const preview = parseHandoffPreview(payload);
  if (!preview) throw new Error("\u670D\u52A1\u7AEF\u672A\u8FD4\u56DE\u63A5\u7EED\u9884\u89C8");
  return preview;
}
async function openHandoffChildSession(receipt) {
  const childId = str(receipt.childId);
  const sourceThreadId = str(receipt.sourceThreadId);
  const harness = str(receipt.sourceHarness);
  if (!childId) return { ok: false, error: "\u56DE\u6267\u5C1A\u65E0\u76EE\u6807\u4F1A\u8BDD\u7F16\u53F7" };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(childId)) return { ok: false, error: "\u76EE\u6807\u4F1A\u8BDD\u7F16\u53F7\u65E0\u6CD5\u6253\u5F00" };
  if (!sourceThreadId) return { ok: false, error: "\u56DE\u6267\u7F3A\u5C11\u6765\u6E90\u4F1A\u8BDD\u7F16\u53F7" };
  if (harness && currentHarnessId() !== harness) {
    try {
      hostBus().emit("cmc:harness-change", { harness });
    } catch {
      return { ok: false, error: "\u65E0\u6CD5\u5207\u6362\u52A9\u624B\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00" };
    }
    const switched = await waitForHarness(harness, HARNESS_SWITCH_TIMEOUT_MS);
    if (!switched) return { ok: false, error: `\u5207\u6362\u5230 ${harness} \u5931\u8D25\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00` };
  }
  let lastError = "navigation-not-confirmed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ack = await hostBus().requestWithAck("cmc:open-session", {
      sessionId: childId,
      parentSessionId: sourceThreadId,
      harness
    }, REMOTE_OPEN_TIMEOUT_MS);
    if (ack && ack.ok === true) return { ok: true };
    lastError = str(ack?.error) || lastError;
    if (attempt === 0 && harness && currentHarnessId() !== harness) {
      const switched = await waitForHarness(harness, 3e3);
      if (!switched) break;
    }
  }
  return { ok: false, error: lastError };
}
function parseHandoffReceipt(payload) {
  const h = payload && typeof payload === "object" ? payload.handoff : null;
  if (!h || typeof h !== "object") return null;
  return {
    requestId: str(h.requestId),
    state: str(h.state) || "unknown",
    sourceThreadId: str(h.sourceThreadId),
    sourceHarness: str(h.sourceHarness),
    targetModel: str(h.targetModel),
    taskId: str(h.taskId),
    childId: str(h.childId),
    selectedCount: Array.isArray(h.selectedItemIds) ? h.selectedItemIds.length : 0,
    omittedCount: num(h.omittedCount),
    coveredFrom: str(h.coveredFrom),
    coveredTo: str(h.coveredTo),
    budgetBytes: num(h.budgetBytes),
    error: str(h.error)
  };
}
function handoffStateLabel(state) {
  switch (state) {
    case "pending":
      return { label: "\u5F85\u6D3E\u53D1\uFF08\u4EC5\u53D7\u7406\u8BB0\u5F55\uFF09", terminal: false };
    case "queued":
      return { label: "\u5DF2\u6392\u961F\uFF08\u76EE\u6807\u4EFB\u52A1\u5DF2\u5EFA\uFF0C\u672A\u5FC5\u5F00\u59CB\uFF09", terminal: false };
    case "starting":
      return { label: "\u542F\u52A8\u4E2D", terminal: false };
    case "running":
      return { label: "\u76EE\u6807\u8FD0\u884C\u4E2D", terminal: false };
    case "completed":
      return { label: "\u76EE\u6807\u4EFB\u52A1\u5DF2\u5B8C\u6210", terminal: true };
    case "failed":
      return { label: "\u76EE\u6807\u4EFB\u52A1\u5931\u8D25", terminal: true };
    case "interrupted":
      return { label: "\u76EE\u6807\u4EFB\u52A1\u4E2D\u65AD", terminal: true };
    case "uncertain":
      return { label: "\u7ED3\u679C\u672A\u77E5\uFF08\u52FF\u6362\u8BF7\u6C42\u53F7\u91CD\u53D1\uFF0C\u7528\u67E5\u8BE2\u6838\u5BF9\uFF09", terminal: true };
    default:
      return { label: state ? `\u672A\u77E5\u72B6\u6001\uFF08${state}\uFF09` : "\u672A\u77E5\u72B6\u6001", terminal: false };
  }
}
async function submitHandoffContinue(body) {
  const payload = await withTimeout(huddleApi("POST", "/api/cross-harness/handoff-continue", body), REQUEST_TIMEOUT_MS);
  const receipt = parseHandoffReceipt(payload);
  if (!receipt) throw new Error("\u670D\u52A1\u7AEF\u672A\u8FD4\u56DE\u63A5\u7EED\u56DE\u6267");
  return receipt;
}
function classifyHandoffSubmitError(message) {
  return /409|预览|过期|已变化|重新预览|preview/i.test(message) ? "conflict" : "unknown";
}
function canQueryHandoff(record, submittedRequestId) {
  return Boolean(record?.requestId || submittedRequestId);
}
function isStaleHandoffPreview(captured, currentToken, currentSourceId, currentTargetModel) {
  return captured.token !== currentToken || captured.sourceId !== currentSourceId || captured.targetModel !== currentTargetModel;
}
async function attemptHandoffSubmit(body) {
  try {
    return { kind: "recorded", receipt: await submitHandoffContinue(body) };
  } catch (e) {
    const raw = String(e?.message || e);
    return { kind: classifyHandoffSubmitError(raw), error: errorText(e) };
  }
}
async function attemptHandoffQuery(requestId) {
  try {
    return { kind: "recorded", receipt: await fetchHandoffReceipt(requestId) };
  } catch (e) {
    const raw = String(e?.message || e);
    return { kind: /不存在|404|not found/i.test(raw) ? "missing" : "unknown", error: errorText(e) };
  }
}
async function fetchHandoffReceipt(requestId) {
  const payload = await withTimeout(huddleApi("GET", "/api/cross-harness/handoffs/" + encodeURIComponent(requestId)), REQUEST_TIMEOUT_MS);
  const receipt = parseHandoffReceipt(payload);
  if (!receipt) throw new Error("\u670D\u52A1\u7AEF\u672A\u8FD4\u56DE\u63A5\u7EED\u72B6\u6001");
  return receipt;
}

// plugins-src/@cmc/huddle/src/workspace-changes.ts
var WORKSPACE_CHANGES_PAGE = 50;
var GIT_DIFF_PLAIN_LINE_LIMIT = 1500;
function normalizeWorkspaceChange(raw) {
  const c = raw && typeof raw === "object" ? raw : null;
  if (!c) return null;
  const r = c;
  const commit = str(r.commit).trim();
  if (!commit) return null;
  const out = {
    commit,
    createdAt: str(r.createdAt),
    files: normalizeFiles(r.files) || [],
    source: str(r.source) === "agent" ? "agent" : "unknown"
  };
  const opt = (key) => {
    const v = str(r[key]).trim();
    if (v) out[key] = key === "summary" ? v.slice(0, 500) : v;
  };
  opt("sessionId");
  opt("harness");
  opt("agentName");
  opt("parentId");
  opt("parentName");
  opt("taskId");
  opt("turnId");
  opt("itemId");
  opt("summary");
  return out;
}
function normalizeWorkspaceChangesPage(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const list = Array.isArray(p.items) ? p.items : [];
  const items = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of list) {
    const item = normalizeWorkspaceChange(raw);
    if (!item || seen.has(item.commit)) continue;
    seen.add(item.commit);
    items.push(item);
    if (items.length >= 500) break;
  }
  const next = str(p.next).trim();
  return { items, next: next && next !== "null" ? next : null };
}
function buildWorkspaceChangesPath(sessionId, opts) {
  let path = `changes?sessionId=${encodeURIComponent(sessionId)}&limit=${opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : WORKSPACE_CHANGES_PAGE}`;
  const before = str(opts.before).trim();
  if (before) path += `&before=${encodeURIComponent(before)}`;
  const agentId = str(opts.agentId).trim();
  if (agentId) path += `&agentId=${encodeURIComponent(agentId)}`;
  const file = str(opts.file).trim();
  if (file) path += `&file=${encodeURIComponent(file)}`;
  return path;
}
function buildWorkspaceChangeDiffPath(commit, sessionId) {
  return `changes/${encodeURIComponent(commit)}?sessionId=${encodeURIComponent(sessionId)}`;
}
function normalizeWorkspaceChangeDiff(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return { diff: str(p.diff), truncated: bool(p.truncated) };
}
function shortCommit(commit) {
  return /^[0-9a-f]{12,}$/i.test(commit) ? commit.slice(0, 8) : commit;
}
function workspaceChangeAgentText(change) {
  if (change.agentName) return `Agent ${change.agentName}`;
  if (change.sessionId) return `Agent ${change.sessionId}`;
  return change.source === "unknown" ? "\u6765\u6E90\u672A\u77E5" : "";
}
function workspaceChangeInitiatorText(change) {
  if (change.parentName) return `\u53D1\u8D77\u4EBA ${change.parentName}`;
  if (change.parentId) return `\u53D1\u8D77\u4EBA ${change.parentId}`;
  return change.source === "unknown" ? "\u53D1\u8D77\u4EBA \u672A\u77E5\u6765\u6E90" : "";
}
function gitDiffLineKind(line) {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ") || line === "---" || line === "+++") return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

// plugins-src/@cmc/huddle/src/workspace-changes-view.tsx
var React2 = __toESM(require("react"), 1);
var import_jsx_runtime2 = require("react/jsx-runtime");
function GitDiffView({ diff }) {
  const lines = diff.split("\n");
  if (lines.length > GIT_DIFF_PLAIN_LINE_LIMIT) {
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("p", { style: styles.rowMeta, children: [
        "diff \u5171 ",
        lines.length,
        " \u884C\uFF0C\u5DF2\u4EE5\u7EAF\u6587\u672C\u663E\u793A\u3002"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("pre", { style: { ...styles.pre, maxHeight: "260px", overflow: "auto", margin: "6px 0" }, children: diff })
    ] });
  }
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-huddle-git-diff", "aria-label": "Git diff", children: lines.map((line, i) => {
    const kind = gitDiffLineKind(line);
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: `cmc-huddle-git-diff-line cmc-huddle-git-diff-${kind}`, children: line || "\xA0" }, i);
  }) });
}
function useWorkspaceChangesState(opts) {
  const { view, snapshot, focusedAgent, gitMountedSessionId, gitFocusedSessionId } = opts;
  const [gitItems, setGitItems] = React2.useState([]);
  const [gitNext, setGitNext] = React2.useState(null);
  const [gitBusy, setGitBusy] = React2.useState("");
  const [gitError, setGitError] = React2.useState("");
  const [gitWorkspaceManual, setGitWorkspaceManual] = React2.useState("");
  const [gitAgentFilter, setGitAgentFilter] = React2.useState("");
  const [gitFileInput, setGitFileInput] = React2.useState("");
  const [gitFileFilter, setGitFileFilter] = React2.useState("");
  const [gitExpanded, setGitExpanded] = React2.useState({});
  const [gitDiffs, setGitDiffs] = React2.useState({});
  const [gitDiffErrors, setGitDiffErrors] = React2.useState({});
  const [gitDiffBusy, setGitDiffBusy] = React2.useState("");
  const [gitSelectedCommit, setGitSelectedCommit] = React2.useState("");
  const gitTicketRef = React2.useRef(0);
  const gitDiffTicketRef = React2.useRef(0);
  const gitWorkspaceSessionId = gitWorkspaceManual || gitFocusedSessionId || gitMountedSessionId;
  const loadGitChanges = React2.useCallback(async (before, append) => {
    const sessionId = gitWorkspaceSessionId;
    if (!sessionId) {
      setGitItems([]);
      setGitNext(null);
      return;
    }
    const ticket = ++gitTicketRef.current;
    setGitBusy(append ? "more" : "first");
    if (!append) setGitError("");
    try {
      const path = buildWorkspaceChangesPath(sessionId, {
        limit: WORKSPACE_CHANGES_PAGE,
        before: before || void 0,
        agentId: gitAgentFilter || void 0,
        file: gitFileFilter || void 0
      });
      const payload = await withTimeout(huddleApi("GET", path), REQUEST_TIMEOUT_MS);
      if (ticket !== gitTicketRef.current) return;
      const page = normalizeWorkspaceChangesPage(payload);
      setGitItems((prev) => {
        if (!append) return page.items;
        const byCommit = /* @__PURE__ */ new Map();
        for (const item of prev) byCommit.set(item.commit, item);
        for (const item of page.items) byCommit.set(item.commit, item);
        return [...byCommit.values()];
      });
      setGitNext(page.next);
      setGitError("");
    } catch (e) {
      if (ticket !== gitTicketRef.current) return;
      const message = str(e?.message || e);
      setGitError(/404|not found|未提供此管理操作|不存在/i.test(message) ? "\u5DE5\u4F5C\u533A\u53D8\u66F4\u63A5\u53E3\u672A\u5C31\u7EEA\uFF08\u7F51\u5173\u5C1A\u672A\u63D0\u4F9B\u8BE5\u8BFB\u53D6\uFF09" : errorText(e));
    } finally {
      if (ticket === gitTicketRef.current) setGitBusy("");
    }
  }, [gitWorkspaceSessionId, gitAgentFilter, gitFileFilter]);
  React2.useEffect(() => {
    if (view !== "changes") {
      gitTicketRef.current += 1;
      gitDiffTicketRef.current += 1;
      return;
    }
    gitDiffTicketRef.current += 1;
    setGitItems([]);
    setGitNext(null);
    setGitExpanded({});
    setGitDiffs({});
    setGitDiffErrors({});
    setGitDiffBusy("");
    setGitSelectedCommit("");
    if (!gitWorkspaceSessionId) {
      gitTicketRef.current += 1;
      setGitItems([]);
      setGitNext(null);
      setGitBusy("");
      return;
    }
    void loadGitChanges(null, false);
    return () => {
      gitTicketRef.current += 1;
      gitDiffTicketRef.current += 1;
    };
  }, [view, gitWorkspaceSessionId, gitAgentFilter, gitFileFilter, loadGitChanges]);
  const fetchGitDiff = React2.useCallback((change, sessionId) => {
    if (!sessionId || gitDiffBusy && gitDiffBusy === change.commit) return;
    const ticket = ++gitDiffTicketRef.current;
    setGitDiffBusy(change.commit);
    setGitDiffErrors((prev) => ({ ...prev, [change.commit]: "" }));
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi("GET", buildWorkspaceChangeDiffPath(change.commit, sessionId)), REQUEST_TIMEOUT_MS);
        if (ticket !== gitDiffTicketRef.current) return;
        setGitDiffs((prev) => ({ ...prev, [change.commit]: normalizeWorkspaceChangeDiff(payload) }));
      } catch (e) {
        if (ticket !== gitDiffTicketRef.current) return;
        const message = str(e?.message || e);
        setGitDiffErrors((prev) => ({
          ...prev,
          [change.commit]: /404|not found|未提供此管理操作|不存在/i.test(message) ? "\u5DE5\u4F5C\u533A\u53D8\u66F4 diff \u63A5\u53E3\u672A\u5C31\u7EEA\uFF08\u7F51\u5173\u5C1A\u672A\u63D0\u4F9B\u8BE5\u8BFB\u53D6\uFF09" : errorText(e)
        }));
      } finally {
        if (ticket === gitDiffTicketRef.current) setGitDiffBusy("");
      }
    })();
  }, [gitDiffBusy]);
  const toggleGitChange = (change) => {
    setGitSelectedCommit(change.commit);
    if (gitExpanded[change.commit]) {
      setGitExpanded((prev) => ({ ...prev, [change.commit]: false }));
      return;
    }
    setGitExpanded((prev) => ({ ...prev, [change.commit]: true }));
    if (!gitDiffs[change.commit]) fetchGitDiff(change, gitWorkspaceSessionId);
  };
  const gitWorkspaceOptions = (() => {
    const autoLabel = gitFocusedSessionId ? `\u8DDF\u968F\u9009\u4E2D Agent${focusedAgent ? ` \xB7 ${agentLabel(focusedAgent)}` : ""}` : gitMountedSessionId ? "\u5F53\u524D\u4F1A\u8BDD" : "\u9009\u62E9\u5DE5\u4F5C\u533A";
    const out = [{ value: "", label: autoLabel }];
    const seen = /* @__PURE__ */ new Set();
    const pushSession = (sid) => {
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      const agent = (snapshot?.agents || []).find((a) => a.sessionId === sid);
      out.push({ value: sid, label: agent ? `${agentLabel(agent)}${agent.harness ? ` \xB7 ${agent.harness}` : ""}` : sid === gitMountedSessionId ? "\u5F53\u524D\u4F1A\u8BDD" : sid });
    };
    pushSession(gitMountedSessionId);
    pushSession(gitFocusedSessionId);
    for (const a of snapshot?.agents || []) if (isRealSession(a)) pushSession(a.sessionId);
    if (gitWorkspaceManual && !seen.has(gitWorkspaceManual)) out.push({ value: gitWorkspaceManual, label: gitWorkspaceManual });
    return out;
  })();
  const gitAgentFilterOptions = (() => {
    const bySession = /* @__PURE__ */ new Map();
    for (const a of snapshot?.agents || []) {
      if (isRealSession(a)) bySession.set(a.sessionId, agentLabel(a));
    }
    for (const item of gitItems) {
      if (!item.sessionId) continue;
      bySession.set(item.sessionId, item.agentName || bySession.get(item.sessionId) || item.sessionId);
    }
    return [...bySession.entries()].map(([value, label]) => ({ value, label }));
  })();
  return {
    gitItems,
    gitNext,
    gitBusy,
    gitError,
    gitWorkspaceManual,
    setGitWorkspaceManual,
    gitAgentFilter,
    setGitAgentFilter,
    gitFileInput,
    setGitFileInput,
    gitFileFilter,
    setGitFileFilter,
    gitExpanded,
    gitDiffs,
    gitDiffErrors,
    gitDiffBusy,
    gitSelectedCommit,
    setGitSelectedCommit,
    gitWorkspaceSessionId,
    gitWorkspaceOptions,
    gitAgentFilterOptions,
    loadGitChanges,
    fetchGitDiff,
    toggleGitChange
  };
}
function renderWorkspaceChangesList(state, onSelect) {
  const {
    gitItems,
    gitNext,
    gitBusy,
    gitError,
    gitWorkspaceManual,
    setGitWorkspaceManual,
    gitAgentFilter,
    setGitAgentFilter,
    gitFileInput,
    setGitFileInput,
    gitFileFilter,
    setGitFileFilter,
    gitExpanded,
    gitSelectedCommit,
    setGitSelectedCommit,
    gitWorkspaceSessionId,
    gitWorkspaceOptions,
    gitAgentFilterOptions,
    loadGitChanges,
    toggleGitChange
  } = state;
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(import_jsx_runtime2.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "center" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: styles.sectionTitle, children: "\u5DE5\u4F5C\u533A\u53D8\u66F4" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: { flex: "1" } }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, disabled: gitBusy === "first" || !gitWorkspaceSessionId, onClick: () => void loadGitChanges(null, false), children: gitBusy === "first" ? "\u8BFB\u53D6\u4E2D\u2026" : "\u5237\u65B0" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowMeta, children: "\u5DE5\u4F5C\u533A" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("select", { style: { ...styles.input, width: "100%", marginTop: "2px" }, "aria-label": "\u5DE5\u4F5C\u533A", value: gitWorkspaceManual, onChange: (e) => setGitWorkspaceManual(e.target.value), children: gitWorkspaceOptions.map((o) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: o.value, children: o.label }, o.value || "__auto")) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowMeta, children: "Agent" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("select", { style: { ...styles.input, width: "100%", marginTop: "2px" }, "aria-label": "\u6309 Agent \u8FC7\u6EE4", value: gitAgentFilter, onChange: (e) => setGitAgentFilter(e.target.value), children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: "", children: "\u5168\u90E8 Agent" }),
        gitAgentFilterOptions.map((o) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: o.value, children: o.label }, o.value))
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("form", { onSubmit: (e) => {
      e.preventDefault();
      setGitFileFilter(gitFileInput.trim());
    }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { style: { display: "block" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowMeta, children: "\u6587\u4EF6\uFF08\u76F8\u5BF9\u8DEF\u5F84\uFF09" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("input", { style: { ...styles.input, width: "100%", marginTop: "2px" }, "aria-label": "\u6309\u6587\u4EF6\u8FC7\u6EE4", placeholder: "\u5982 src/client.tsx", value: gitFileInput, onChange: (e) => setGitFileInput(e.target.value) })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "submit", style: styles.smallButton, children: "\u8FC7\u6EE4" }),
        gitFileInput || gitFileFilter ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => {
          setGitFileInput("");
          setGitFileFilter("");
        }, children: "\u6E05\u9664\u6587\u4EF6\u8FC7\u6EE4" }) : null
      ] })
    ] }),
    gitBusy === "first" && !gitItems.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: "\u6B63\u5728\u8BFB\u53D6\u5DE5\u4F5C\u533A\u53D8\u66F4\u2026" }) : null,
    !gitBusy && !gitWorkspaceSessionId ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: "\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u5DE5\u4F5C\u533A\u4F1A\u8BDD\uFF1A\u8BF7\u9009\u62E9 Agent\uFF0C\u6216\u6253\u5F00\u4E00\u4E2A\u4F1A\u8BDD\u540E\u518D\u67E5\u770B\u53D8\u66F4\u3002" }) : null,
    !gitBusy && gitWorkspaceSessionId && !gitItems.length && !gitError ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: gitAgentFilter || gitFileFilter ? "\u5F53\u524D\u8FC7\u6EE4\u6761\u4EF6\u4E0B\u6682\u65E0\u5DE5\u4F5C\u533A\u53D8\u66F4\u8BB0\u5F55\u3002" : "\u8BE5\u5DE5\u4F5C\u533A\u6682\u65E0\u63D0\u4EA4\u8BB0\u5F55\u3002" }) : null,
    gitItems.map((item) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
      "button",
      {
        type: "button",
        style: { ...styles.row, ...gitSelectedCommit === item.commit ? styles.rowSelected : null },
        "aria-pressed": gitSelectedCommit === item.commit ? "true" : "false",
        onClick: () => {
          setGitSelectedCommit(item.commit);
          onSelect();
          if (!gitExpanded[item.commit]) toggleGitChange(item);
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowTitle, title: item.commit, children: item.summary || item.files[0] || shortCommit(item.commit) }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "cmc-huddle-chip", children: item.source === "agent" ? "Agent" : "\u672A\u77E5\u6765\u6E90" })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowMetaLine, children: [timeTextSec(item.createdAt) || timeText(item.createdAt), workspaceChangeAgentText(item), item.files.length ? `${item.files.length} \u4E2A\u6587\u4EF6` : "\u65E0\u6587\u4EF6\u8BB0\u5F55"].filter(Boolean).join(" \xB7 ") })
        ]
      },
      item.commit
    )),
    gitNext && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, disabled: !!gitBusy, onClick: () => void loadGitChanges(gitNext, true), children: "\u66F4\u65E9\u7684\u53D8\u66F4" })
  ] });
}
function renderWorkspaceChangesDetail(state, onBackToList) {
  const {
    gitItems,
    gitBusy,
    gitError,
    gitAgentFilter,
    gitFileFilter,
    gitExpanded,
    gitDiffs,
    gitDiffErrors,
    gitDiffBusy,
    gitSelectedCommit,
    gitWorkspaceSessionId,
    setGitFileInput,
    setGitFileFilter,
    loadGitChanges,
    fetchGitDiff,
    toggleGitChange
  } = state;
  const gitChangeItem = (change) => {
    const expanded = Boolean(gitExpanded[change.commit]);
    const diff = gitDiffs[change.commit];
    const diffError = gitDiffErrors[change.commit] || "";
    const diffBusy = gitDiffBusy === change.commit;
    const stamp = timeTextSec(change.createdAt) || timeText(change.createdAt);
    const metaParts = [
      workspaceChangeAgentText(change),
      workspaceChangeInitiatorText(change),
      change.harness ? `\u52A9\u624B ${change.harness}` : "",
      change.taskId ? `\u4EFB\u52A1 ${change.taskId.slice(0, 8)}` : ""
    ].filter(Boolean);
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { ...styles.card, marginBottom: "8px", ...gitSelectedCommit === change.commit ? styles.rowSelected : null }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
          "button",
          {
            type: "button",
            style: { ...styles.smallButton, border: "0", padding: "1px 2px", fontWeight: 600 },
            "aria-expanded": expanded ? "true" : "false",
            title: change.commit,
            onClick: () => toggleGitChange(change),
            children: [
              expanded ? "\u25BE " : "\u25B8 ",
              change.summary || change.files[0] || shortCommit(change.commit)
            ]
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "cmc-huddle-chip", children: change.source === "agent" ? "Agent \u63D0\u4EA4" : "\u672A\u77E5\u6765\u6E90" }),
        stamp ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: styles.rowMeta, children: stamp }) : null
      ] }),
      metaParts.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMetaLine, children: metaParts.join(" \xB7 ") }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("details", { style: styles.rowMeta, children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("summary", { style: { cursor: "pointer" }, children: [
          "\u63D0\u4EA4 ",
          shortCommit(change.commit)
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { overflowWrap: "anywhere", userSelect: "text" }, children: [
          "Git ",
          change.commit,
          change.sessionId && /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
            "\u4F1A\u8BDD ",
            change.sessionId
          ] }),
          change.taskId && /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
            "\u4EFB\u52A1 ",
            change.taskId
          ] }),
          change.turnId && /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
            "\u8F6E\u6B21 ",
            change.turnId
          ] }),
          change.itemId && /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
            "\u64CD\u4F5C ",
            change.itemId
          ] })
        ] })
      ] }),
      change.files.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { marginTop: "2px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { style: styles.rowMeta, children: [
          "\u6587\u4EF6\uFF08",
          change.files.length,
          "\uFF09"
        ] }),
        change.files.map((f) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "button",
          {
            type: "button",
            className: "cmc-huddle-git-file",
            title: `\u6309\u6B64\u6587\u4EF6\u8FC7\u6EE4\uFF1A${f}`,
            onClick: () => {
              setGitFileInput(f);
              setGitFileFilter(f);
              onBackToList();
            },
            children: f
          },
          f
        ))
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMeta, children: "\u6587\u4EF6\uFF1A\u672A\u8BB0\u5F55" }),
      expanded ? diffBusy ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMeta, role: "status", children: "\u6B63\u5728\u8BFB\u53D6 diff\u2026" }) : diffError ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.error, role: "alert", children: diffError }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => fetchGitDiff(change, gitWorkspaceSessionId), children: "\u91CD\u8BD5\u8BFB\u53D6 diff" })
      ] }) : diff ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
        diff.diff ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(GitDiffView, { diff: diff.diff }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMeta, children: "\uFF08\u8BE5\u63D0\u4EA4\u6CA1\u6709 diff \u6587\u672C\uFF09" }),
        diff.truncated ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: "diff \u5DF2\u622A\u65AD\uFF0C\u4EC5\u663E\u793A\u670D\u52A1\u7AEF\u8FD4\u56DE\u7684\u90E8\u5206\u5185\u5BB9\u3002" }) : null
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMeta, children: "\u5C1A\u672A\u8BFB\u53D6 diff\u3002" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => fetchGitDiff(change, gitWorkspaceSessionId), children: "\u8BFB\u53D6 diff" })
      ] }) : null
    ] }, change.commit);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(import_jsx_runtime2.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: styles.sectionTitle, children: "\u5DE5\u4F5C\u533A\u53D8\u66F4" }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.rowMeta, children: [gitAgentFilter ? "\u5DF2\u6309 Agent \u8FC7\u6EE4" : "", gitFileFilter ? `\u6587\u4EF6 ${gitFileFilter}` : ""].filter(Boolean).join(" \xB7 ") }),
    gitError ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.error, role: "alert", children: gitError }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", style: styles.smallButton, disabled: gitBusy === "first" || !gitWorkspaceSessionId, onClick: () => void loadGitChanges(null, false), children: "\u91CD\u8BD5" })
    ] }) : null,
    gitBusy === "first" && !gitItems.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: "\u6B63\u5728\u8BFB\u53D6\u5DE5\u4F5C\u533A\u53D8\u66F4\u2026" }) : null,
    !gitBusy && !gitWorkspaceSessionId ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { style: styles.note, children: "\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u5DE5\u4F5C\u533A\u4F1A\u8BDD\uFF1A\u8BF7\u9009\u62E9 Agent\uFF0C\u6216\u6253\u5F00\u4E00\u4E2A\u4F1A\u8BDD\u540E\u518D\u67E5\u770B\u53D8\u66F4\u3002" }) : null,
    !gitBusy && gitWorkspaceSessionId && !gitItems.length && !gitError ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "cmc-huddle-empty", children: gitAgentFilter || gitFileFilter ? "\u5F53\u524D\u8FC7\u6EE4\u6761\u4EF6\u4E0B\u6682\u65E0\u5DE5\u4F5C\u533A\u53D8\u66F4\u8BB0\u5F55\u3002" : "\u8BE5\u5DE5\u4F5C\u533A\u6682\u65E0\u63D0\u4EA4\u8BB0\u5F55\u3002" }) : null,
    gitItems.length > 0 && gitChangeItem(gitItems.find((item) => item.commit === gitSelectedCommit) || gitItems[0])
  ] });
}

// plugins-src/@cmc/huddle/src/components.tsx
var React3 = __toESM(require("react"), 1);
var import_jsx_runtime3 = require("react/jsx-runtime");
function HuddleRefreshIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("path", { d: "M20 3v5h-5" })
  ] });
}
function HuddleMoreIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("circle", { cx: "5", cy: "12", r: "1.8" }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("circle", { cx: "12", cy: "12", r: "1.8" }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("circle", { cx: "19", cy: "12", r: "1.8" })
  ] });
}
function stepsBar(group) {
  const s = group.steps;
  if (!s || !s.total) return null;
  const pct = Math.min(100, Math.round(s.done / s.total * 100));
  const extra = [
    s.running ? `${s.running} \u6267\u884C\u4E2D` : "",
    s.waiting ? `${s.waiting} \u7B49\u5F85\u4E2D` : "",
    s.queued ? `${s.queued} \u6392\u961F\u4E2D` : "",
    s.failed ? `${s.failed} \u5931\u8D25` : ""
  ].filter(Boolean).join(" \xB7 ");
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { "aria-label": `\u8FDB\u5EA6 ${s.done}/${s.total}`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", alignItems: "center", gap: "8px", margin: "6px 0 2px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: styles.barTrack, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { ...styles.barFill, width: pct + "%" } }) }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: styles.rowMeta, children: [
        s.done,
        "/",
        s.total,
        " \u6B65"
      ] })
    ] }),
    extra ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: styles.rowMeta, children: extra }) : null
  ] });
}
function ApprovalCard({ item, disabled, busy, onRespond }) {
  const [answers, setAnswers] = React3.useState({});
  const questions = item.questions;
  const isQuestion = item.kind === "question";
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: styles.card, role: "group", "aria-label": item.summary, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("b", { children: item.summary }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: styles.rowMeta, children: [item.projectName, item.agentId, timeText(item.createdAt)].filter(Boolean).join(" \xB7 ") }),
    isQuestion && questions.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("form", { onSubmit: (e) => {
      e.preventDefault();
      onRespond(item, { answers: wrapAnswers(answers) });
    }, children: [
      questions.map((q, i) => {
        const qid = str(q.id) || String(i);
        return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { style: { display: "block" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { children: str(q.question) || str(q.header) || "\u8BF7\u56DE\u7B54" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
            "input",
            {
              style: { ...styles.input, width: "100%" },
              required: true,
              autoComplete: "off",
              value: answers[qid] || "",
              onChange: (e) => setAnswers({ ...answers, [qid]: e.target.value })
            }
          )
        ] }, qid);
      }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "submit", style: styles.smallButton, disabled: disabled || busy, children: "\u63D0\u4EA4\u56DE\u7B54" })
    ] }) : isQuestion ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { style: styles.note, children: "\u8BE5\u95EE\u9898\u7F3A\u5C11\u7ED3\u6784\u5316\u9898\u76EE\uFF0C\u6682\u65F6\u65E0\u6CD5\u5728\u6B64\u63D0\u4EA4\u56DE\u7B54\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => onRespond(item, { decision: "accept", scope: "once" }), children: "\u5141\u8BB8" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => onRespond(item, { decision: "accept", scope: "turn" }), children: "\u6279\u51C6\u672C\u8F6E" }),
      item.groupId ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => onRespond(item, { decision: "accept", scope: "group" }), children: "\u6279\u51C6\u672C\u623F" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => onRespond(item, { decision: "decline", scope: "once" }), children: "\u62D2\u7EDD" })
    ] })
  ] });
}
function AgentActionControls({ agent, disabled, busyAction, onAction }) {
  const [steerText, setSteerText] = React3.useState("");
  const actions = availableAgentActions(agent);
  const busy = busyAction.startsWith(agent.agentId + ":");
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: { display: "inline-flex", gap: "4px", alignItems: "center", flexWrap: "wrap" }, children: [
    actions.includes("steer") ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: { display: "inline-flex", gap: "4px", alignItems: "center" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        "input",
        {
          "aria-label": `\u5F15\u5BFC\u8BF4\u660E ${agentLabel(agent)}`,
          placeholder: "\u5F15\u5BFC\u8BF4\u660E",
          style: { ...styles.input, margin: 0, width: "120px" },
          value: steerText,
          onChange: (e) => setSteerText(e.target.value)
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        "button",
        {
          type: "button",
          style: styles.smallButton,
          disabled: disabled || busy || !steerText.trim(),
          "aria-label": `${agentActionLabel("steer")} ${agentLabel(agent)}`,
          onClick: () => onAction(agent, "steer", steerText),
          children: agentActionLabel("steer")
        }
      )
    ] }) : null,
    actions.filter((a) => a !== "steer").map((action) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
      "button",
      {
        type: "button",
        style: styles.smallButton,
        disabled: disabled || busy,
        "aria-label": `${agentActionLabel(action)} ${agentLabel(agent)}`,
        onClick: () => onAction(agent, action),
        children: [
          agentActionLabel(action),
          busyAction === agent.agentId + ":" + action ? "\u2026" : ""
        ]
      },
      action
    ))
  ] });
}
function ConcurrencySettings() {
  const [view, setView] = React3.useState(null);
  const [values, setValues] = React3.useState({
    globalMax: String(CONCURRENCY_DEFAULTS.globalMax),
    perParentMax: String(CONCURRENCY_DEFAULTS.perParentMax),
    defaultPerHarness: String(CONCURRENCY_DEFAULTS.defaultPerHarness)
  });
  const [loading, setLoading] = React3.useState(false);
  const [saving, setSaving] = React3.useState(false);
  const [error, setError] = React3.useState("");
  const [errorField, setErrorField] = React3.useState("");
  const [saved, setSaved] = React3.useState(false);
  const loadedRef = React3.useRef(false);
  const ticketRef = React3.useRef(0);
  const applyView = (next) => {
    setView(next);
    setValues({
      globalMax: String(next.policy.globalMax),
      perParentMax: String(next.policy.perParentMax),
      defaultPerHarness: String(next.policy.defaultPerHarness)
    });
  };
  const load = async (force = false) => {
    if (loadedRef.current && !force) return;
    const ticket = ++ticketRef.current;
    setLoading(true);
    setError("");
    setErrorField("");
    try {
      const next = await fetchConcurrencyPolicy();
      if (ticket !== ticketRef.current) return;
      loadedRef.current = true;
      applyView(next);
    } catch (e) {
      if (ticket !== ticketRef.current) return;
      setError(errorText(e));
    } finally {
      if (ticket === ticketRef.current) setLoading(false);
    }
  };
  const onToggle = (event) => {
    if (event.currentTarget.open) void load();
  };
  const onChange = (key) => (event) => {
    setValues((prev) => ({ ...prev, [key]: event.target.value }));
    if (error) {
      setError("");
      setErrorField("");
    }
    if (saved) setSaved(false);
  };
  const onSubmit = (event) => {
    event.preventDefault();
    if (event.nativeEvent.isComposing || saving || loading) return;
    const parsed = parseConcurrencyForm(values);
    if (parsed.ok === false) {
      setError(parsed.message);
      setErrorField(parsed.field);
      setSaved(false);
      return;
    }
    setSaving(true);
    setError("");
    setErrorField("");
    void (async () => {
      try {
        const next = await saveConcurrencyPolicy(parsed.body);
        loadedRef.current = true;
        applyView(next);
        setSaved(true);
      } catch (e) {
        setError(errorText(e));
        setSaved(false);
      } finally {
        setSaving(false);
      }
    })();
  };
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("details", { onToggle, style: { borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))", padding: "6px 0" }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("summary", { style: { cursor: "pointer", fontWeight: 600 }, children: [
      "\u5E76\u53D1\u8BBE\u7F6E",
      view ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: { ...styles.rowMeta, marginLeft: "8px", fontWeight: 400 }, children: [
        "\u8FD0\u884C ",
        view.activeCount ?? "?",
        " \xB7 \u6392\u961F ",
        view.queuedCount ?? "?"
      ] }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("form", { "aria-label": "\u5E76\u53D1\u8BBE\u7F6E", noValidate: true, onSubmit, style: { display: "flex", flexDirection: "column", gap: "2px", paddingTop: "6px" }, children: [
      loading && !view ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { style: styles.note, role: "status", children: "\u6B63\u5728\u8BFB\u53D6\u2026" }) : null,
      CONCURRENCY_FIELDS.map(({ key, label }) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", alignItems: "center", gap: "8px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("label", { htmlFor: "cmc-huddle-concurrency-" + key, style: { flex: "0 0 118px" }, children: label }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
          "input",
          {
            id: "cmc-huddle-concurrency-" + key,
            name: key,
            type: "number",
            inputMode: "numeric",
            min: 1,
            step: 1,
            required: true,
            "aria-invalid": errorField === key ? "true" : "false",
            "aria-describedby": errorField === key ? "cmc-huddle-concurrency-error" : void 0,
            style: { ...styles.input, margin: 0, flex: "1 1 auto", minWidth: "0", width: "100%" },
            value: values[key],
            onChange: onChange(key),
            disabled: loading || saving
          }
        )
      ] }, key)),
      error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { id: "cmc-huddle-concurrency-error", style: { ...styles.error, padding: "2px 0" }, role: "alert", children: error }) : null,
      saved && !error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { style: { ...styles.note, padding: "2px 0" }, role: "status", children: "\u5DF2\u4FDD\u5B58" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "center", paddingTop: "4px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "submit", style: styles.smallButton, disabled: loading || saving, children: saving ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58" }),
        !view && !loading ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => void load(true), children: "\u91CD\u65B0\u8BFB\u53D6" }) : null
      ] })
    ] })
  ] });
}
var deliveryFields = [
  ["tellWakeThreshold", "\u544A\u77E5\u5524\u9192\u9608\u503C\uFF08\u6761\uFF09", 1, 16],
  ["mergeDelayMs", "\u5408\u5E76\u7B49\u5F85\uFF08\u6BEB\u79D2\uFF09", 100, 5e3],
  ["askReminderSeconds", "\u63D0\u95EE\u63D0\u9192\u95F4\u9694\uFF08\u79D2\uFF09", 10, 3600],
  ["askTtlHours", "\u63D0\u95EE\u6709\u6548\u671F\uFF08\u5C0F\u65F6\uFF09", 1, 168]
];
function HuddleMessageSettings() {
  const [settings, setSettings] = React3.useState();
  const [busy, setBusy] = React3.useState(false);
  const [error, setError] = React3.useState("");
  const [saved, setSaved] = React3.useState(false);
  const [version, setVersion] = React3.useState(0);
  async function request(patch) {
    if (busy) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const data = await withTimeout(huddleApi(patch ? "POST" : "GET", "/api/mobile-management/huddle/settings", patch), REQUEST_TIMEOUT_MS);
      if (typeof data?.autoRead !== "boolean" || deliveryFields.some(([key]) => !Number.isInteger(data[key]))) throw Error("\u672A\u80FD\u8BFB\u53D6\u6D88\u606F\u8BBE\u7F6E");
      setSettings(data);
      setVersion((v) => v + 1);
      setSaved(Boolean(patch));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function submit(event) {
    event.preventDefault();
    if (!settings || busy) return;
    const values = new FormData(event.currentTarget), patch = {};
    for (const [key] of deliveryFields) {
      const value = Number(values.get(key));
      if (value !== settings[key]) patch[key] = value;
    }
    if (values.has("autoRead") !== settings.autoRead) patch.autoRead = !settings.autoRead;
    if (Object.keys(patch).length) void request(patch);
    else setSaved(true);
  }
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("details", { style: { padding: "6px 0" }, onToggle: (e) => {
    if (e.currentTarget.open && !settings) void request();
  }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("summary", { style: { cursor: "pointer", fontWeight: 600 }, children: "\u6D88\u606F\u8BBE\u7F6E" }),
    settings ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("form", { onSubmit: submit, onInput: () => setSaved(false), children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { style: styles.note, children: "\u544A\u77E5\u6D88\u606F\u6512\u591F\u6761\u6570\u540E\uFF0C\u5728\u4F1A\u8BDD\u7A7A\u95F2\u65F6\u5408\u5E76\u5524\u9192\u3002\u63D0\u95EE\u548C\u6709\u6548\u56DE\u590D\u4E0D\u53D7\u6761\u6570\u9650\u5236\u3002" }),
      deliveryFields.map(([key, label, min, max]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { style: { display: "flex", alignItems: "center", gap: 6 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "1 1 auto" }, children: label }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { name: key, type: "number", required: true, min, max, defaultValue: settings[key], disabled: busy, style: { ...styles.input, width: 76 } })
      ] }, key)),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { style: { display: "block", padding: "6px 0" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { name: "autoRead", type: "checkbox", defaultChecked: settings.autoRead, disabled: busy }),
        " \u81EA\u52A8\u6807\u8BB0\u544A\u77E5\u548C\u56DE\u590D\u5DF2\u8BFB"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: busy ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58" }),
      saved ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { role: "status", style: styles.note, children: " \u5DF2\u4FDD\u5B58" }) : null
    ] }, version) : busy ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { role: "status", style: styles.note, children: "\u6B63\u5728\u8BFB\u53D6\u2026" }) : null,
    error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("p", { style: styles.error, role: "alert", children: [
      error,
      " ",
      !settings ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { style: styles.smallButton, onClick: () => void request(), children: "\u91CD\u8BD5" }) : null
    ] }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/console.tsx
var React8 = __toESM(require("react"), 1);

// plugins-src/@cmc/huddle/src/hive-room-panel.tsx
var React4 = __toESM(require("react"), 1);
var import_jsx_runtime4 = require("react/jsx-runtime");
var SEAT_TIERS = [
  { id: "ask", label: "\u8BE2\u95EE" },
  { id: "plan", label: "\u89C4\u5212" },
  { id: "readonly", label: "\u53EA\u8BFB" },
  { id: "auto_edit", label: "\u81EA\u52A8\u7F16\u8F91" },
  { id: "full", label: "\u5B8C\u5168" }
];
function HiveRoomPanel({ groupId, members, events, disabled }) {
  const [tab, setTab] = React4.useState("board");
  const [tasks, setTasks] = React4.useState([]);
  const [rounds, setRounds] = React4.useState([]);
  const [policies, setPolicies] = React4.useState({});
  const [proposals, setProposals] = React4.useState([]);
  const [rules, setRules] = React4.useState([]);
  const [newTaskTitle, setNewTaskTitle] = React4.useState("");
  const [newTaskFiles, setNewTaskFiles] = React4.useState("");
  const [blindPrompt, setBlindPrompt] = React4.useState("");
  const [error, setError] = React4.useState("");
  const [busy, setBusy] = React4.useState(false);
  const loadSeqRef = React4.useRef(0);
  const loadAll = React4.useCallback(async () => {
    if (!groupId) return;
    const seq = ++loadSeqRef.current;
    try {
      const [tRes, bRes, pRes, prRes, rRes] = await Promise.all([
        withTimeout(huddleApi("GET", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi("GET", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/blind-rounds`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi("GET", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/policies`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi("GET", `/api/console-management/huddle/proposals?status=pending`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi("GET", `/api/console-management/huddle/approval-rules?groupId=${encodeURIComponent(groupId)}`), REQUEST_TIMEOUT_MS)
      ]);
      if (seq !== loadSeqRef.current) return;
      setTasks(tRes?.tasks ?? []);
      setRounds(bRes?.rounds ?? []);
      const pMap = {};
      for (const row of pRes?.seatPolicies ?? []) {
        pMap[row.agentId] = row.tier;
      }
      setPolicies(pMap);
      setProposals(prRes?.proposals ?? []);
      setRules(rRes?.rules ?? []);
      setError("");
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(errorText(e));
    }
  }, [groupId]);
  React4.useEffect(() => {
    loadSeqRef.current += 1;
    setTasks([]);
    setRounds([]);
    setPolicies({});
    setProposals([]);
    setRules([]);
    setNewTaskTitle("");
    setNewTaskFiles("");
    setBlindPrompt("");
    setError("");
    setBusy(false);
    void loadAll();
  }, [groupId, loadAll]);
  const addTask = async (e) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title || busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      const files = newTaskFiles.split(",").map((s) => s.trim()).filter(Boolean);
      await withTimeout(huddleApi("POST", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks`, {
        tasks: [{ title, files }]
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setNewTaskTitle("");
      setNewTaskFiles("");
      await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  const completeTask = async (task, nextStatus = "done") => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi("POST", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
        expectedRevision: task.revision,
        status: nextStatus
      }), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  const startBlind = async (e) => {
    e.preventDefault();
    const prompt = blindPrompt.trim();
    if (!prompt || busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi("POST", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/blind-rounds`, {
        prompt
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setBlindPrompt("");
      await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  const setTier = async (agentId, tier) => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi("PATCH", `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(agentId)}/policy`, {
        tier
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setPolicies((prev) => ({ ...prev, [agentId]: tier }));
      setError("");
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  const decideProposal = async (proposalId, decision) => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi("POST", `/api/console-management/huddle/proposals/${encodeURIComponent(proposalId)}/decide`, {
        decision
      }), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  const revokeRule = async (ruleId) => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi("DELETE", `/api/console-management/huddle/approval-rules/${encodeURIComponent(ruleId)}`), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: "8px", padding: "6px 0" }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("button", { type: "button", style: styles.smallButton, disabled: tab === "board", onClick: () => setTab("board"), children: [
        "\u5206\u5DE5\u770B\u677F (",
        tasks.length,
        ")"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("button", { type: "button", style: styles.smallButton, disabled: tab === "blind", onClick: () => setTab("blind"), children: [
        "\u76F2\u7B54\u5BF9\u6BD4 (",
        rounds.length,
        ")"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: tab === "seats", onClick: () => setTab("seats"), children: "\u5E2D\u4F4D\u6743\u9650" }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("button", { type: "button", style: styles.smallButton, disabled: tab === "rules", onClick: () => setTab("rules"), children: [
        "\u5BA1\u6279\u89C4\u5219 (",
        rules.length,
        ")"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: () => void loadAll(), children: "\u5237\u65B0" })
    ] }),
    error ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("p", { style: styles.error, role: "alert", children: error }) : null,
    proposals.length ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: styles.card, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("b", { children: "\u5F85\u5BA1\u6279\u5EFA\u623F\u63D0\u6848" }),
      proposals.map((p) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginTop: "4px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("span", { style: styles.rowMeta, children: [
          p.title,
          "\uFF08",
          p.mode,
          " \xB7 ",
          p.memberAgentIds.length,
          " \u4EBA\uFF09"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("span", { style: { display: "flex", gap: "4px" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void decideProposal(p.proposalId, "approved"), children: "\u5EFA\u623F" }),
          /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void decideProposal(p.proposalId, "rejected"), children: "\u9A73\u56DE" })
        ] })
      ] }, p.proposalId))
    ] }) : null,
    tab === "board" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: "6px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("form", { onSubmit: addTask, style: { display: "flex", gap: "6px", flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("input", { style: { ...styles.input, margin: 0, flex: "1 1 160px" }, placeholder: "\u65B0\u4EFB\u52A1\u6807\u9898", value: newTaskTitle, onChange: (e) => setNewTaskTitle(e.target.value) }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("input", { style: { ...styles.input, margin: 0, flex: "1 1 140px" }, placeholder: "\u8D1F\u8D23\u6587\u4EF6\uFF08\u9017\u53F7\u5206\u9694\uFF09", value: newTaskFiles, onChange: (e) => setNewTaskFiles(e.target.value) }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "submit", style: styles.smallButton, disabled: disabled || busy || !newTaskTitle.trim(), children: "\u6DFB\u52A0\u4EFB\u52A1" })
      ] }),
      tasks.map((t) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { ...styles.card, display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { children: [
          /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("b", { children: t.title }),
          /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: styles.rowMeta, children: [
            t.status,
            " \xB7 v",
            t.revision,
            t.assigneeAgentId ? ` \xB7 ${t.assigneeAgentId}` : "",
            t.files.length ? ` \xB7 ${t.files.join(", ")}` : ""
          ] })
        ] }),
        t.status === "reviewing" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("span", { style: { display: "flex", gap: "4px" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void completeTask(t, "closed"), children: "\u901A\u8FC7\u7ED3\u9879" }),
          /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void completeTask(t, "open"), children: "\u6253\u56DE\u91CD\u505A" })
        ] }) : t.status !== "done" && t.status !== "closed" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void completeTask(t, "done"), children: "\u6807\u4E3A\u5B8C\u6210" }) : null
      ] }, t.taskId))
    ] }) : null,
    tab === "blind" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: "6px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("form", { onSubmit: startBlind, style: { display: "flex", gap: "6px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("input", { style: { ...styles.input, margin: 0, flex: "1 1 auto" }, placeholder: "\u53D1\u8D77\u72EC\u7ACB\u76F2\u7B54\u9898\u76EE", value: blindPrompt, onChange: (e) => setBlindPrompt(e.target.value) }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "submit", style: styles.smallButton, disabled: disabled || busy || !blindPrompt.trim(), children: "\u53D1\u8D77\u76F2\u7B54" })
      ] }),
      rounds.map((r) => {
        const answers = Array.isArray(r.answers) && r.answers.length ? r.answers : events.filter((ev) => ev.blindRoundId === r.roundId);
        return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("b", { children: [
            "\u8F6E\u6B21 ",
            r.roundId,
            " \xB7 ",
            r.status === "revealed" ? "\u5DF2\u63ED\u6653" : "\u76F2\u7B54\u4E2D \xB7 \u4EC5\u4EBA\u7C7B\u53EF\u89C1"
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: styles.rowMeta, children: [
            "\u5DF2\u63D0\u4EA4 ",
            r.submittedIds.length,
            "/",
            r.participantIds.length
          ] }),
          answers.length ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "6px", marginTop: "6px" }, children: answers.map((ans) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { padding: "6px", borderRadius: "6px", background: "rgba(128,128,128,.08)" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("div", { style: styles.rowMeta, children: ans.fromAgentId || "\u672A\u77E5\u6210\u5458" }),
            /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("div", { style: { whiteSpace: "pre-wrap" }, children: ans.text })
          ] }, ans.id)) }) : null
        ] }, r.roundId);
      })
    ] }) : null,
    tab === "seats" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: "6px" }, children: members.map((m) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { ...styles.card, display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("span", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("b", { children: agentLabel(m) }),
        " ",
        /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("span", { style: styles.rowMeta, children: [
          "(",
          m.harness,
          ")"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
        "select",
        {
          "aria-label": `\u5E2D\u4F4D\u6743\u9650 ${agentLabel(m)}`,
          style: { ...styles.input, margin: 0, width: "auto" },
          value: policies[m.agentId] ?? "ask",
          disabled: disabled || busy,
          onChange: (e) => void setTier(m.agentId, e.target.value),
          children: SEAT_TIERS.map((tier) => /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("option", { value: tier.id, children: tier.label }, tier.id))
        }
      )
    ] }, m.agentId)) }) : null,
    tab === "rules" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: "6px" }, children: rules.length ? rules.map((r) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: { ...styles.card, display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("b", { children: r.pattern || r.approvalType }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { style: styles.rowMeta, children: [
          r.scope === "group" ? "\u672C\u623F" : "\u672C\u8F6E",
          " \xB7 ",
          r.decision === "accept" ? "\u5141\u8BB8" : "\u62D2\u7EDD",
          r.agentId ? ` \xB7 ${r.agentId}` : ""
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: styles.smallButton, disabled: disabled || busy, onClick: () => void revokeRule(r.id), children: "\u64A4\u9500" })
    ] }, r.id)) : /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("p", { style: styles.note, children: "\u5F53\u524D\u623F\u95F4\u6682\u65E0\u6279\u91CF\u5BA1\u6279\u89C4\u5219\u3002" }) }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/remote-mcp-view.tsx
var React5 = __toESM(require("react"), 1);
var import_jsx_runtime5 = require("react/jsx-runtime");
function useRemoteMcpState(open, view, onOpenedSession) {
  const [remoteTasks, setRemoteTasks] = React5.useState([]);
  const [remoteCursor, setRemoteCursor] = React5.useState(null);
  const [remoteHasMore, setRemoteHasMore] = React5.useState(false);
  const [remoteBusy, setRemoteBusy] = React5.useState("");
  const [remoteError, setRemoteError] = React5.useState("");
  const [remoteNotice, setRemoteNotice] = React5.useState("");
  const [remoteOpeningId, setRemoteOpeningId] = React5.useState("");
  const [selectedRemoteId, setSelectedRemoteId] = React5.useState("");
  const remoteTicketRef = React5.useRef(0);
  const loadRemoteTasks = React5.useCallback(async (cursor, append) => {
    const ticket = ++remoteTicketRef.current;
    setRemoteBusy(append ? "more" : "first");
    if (!append) setRemoteError("");
    try {
      const path = "remote-mcp-tasks?limit=" + REMOTE_MCP_PAGE + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      const payload = await withTimeout(huddleApi("GET", path), REQUEST_TIMEOUT_MS);
      if (ticket !== remoteTicketRef.current) return;
      const page = normalizeRemoteMcpTasks(payload);
      setRemoteTasks((prev) => {
        if (!append) return page.tasks;
        const byId = /* @__PURE__ */ new Map();
        for (const t of prev) byId.set(t.taskId, t);
        for (const t of page.tasks) byId.set(t.taskId, t);
        return [...byId.values()];
      });
      setRemoteCursor(page.nextCursor);
      setRemoteHasMore(page.hasMore && Boolean(page.nextCursor));
      setRemoteError("");
    } catch (e) {
      if (ticket !== remoteTicketRef.current) return;
      const message = str(e?.message || e);
      setRemoteError(/404|not found|未提供此管理操作|不存在/i.test(message) ? "\u8FDC\u7A0B MCP \u4EFB\u52A1\u63A5\u53E3\u672A\u5C31\u7EEA\uFF08\u7F51\u5173\u5C1A\u672A\u63D0\u4F9B\u8BE5\u8BFB\u53D6\uFF09" : errorText(e));
    } finally {
      if (ticket === remoteTicketRef.current) setRemoteBusy("");
    }
  }, []);
  React5.useEffect(() => {
    if (!open || view !== "remote") return;
    void loadRemoteTasks(null, false);
    return () => {
      remoteTicketRef.current += 1;
    };
  }, [open, view, loadRemoteTasks]);
  const openRemoteTask = (task) => {
    if (!task.sessionId || remoteOpeningId) return;
    setRemoteOpeningId(task.taskId);
    setRemoteError("");
    setRemoteNotice(task.harness ? `\u6B63\u5728\u5207\u6362\u5230 ${task.harness} \u5E76\u6253\u5F00\u4F1A\u8BDD\u2026` : "\u6B63\u5728\u6253\u5F00\u4F1A\u8BDD\u2026");
    void (async () => {
      const result = await openRemoteMcpSession(task);
      setRemoteOpeningId("");
      if (result.ok) {
        setRemoteNotice("");
        onOpenedSession();
      } else {
        setRemoteNotice(`\u6253\u5F00\u5931\u8D25\uFF1A${result.error || "\u672A\u77E5\u9519\u8BEF"}\uFF08\u53EF\u76F4\u63A5\u91CD\u8BD5\uFF09`);
      }
    })();
  };
  const selectedRemoteTask = remoteTasks.find((t) => t.taskId === selectedRemoteId) || remoteTasks[0] || null;
  return {
    remoteTasks,
    remoteCursor,
    remoteHasMore,
    remoteBusy,
    remoteError,
    remoteNotice,
    remoteOpeningId,
    selectedRemoteTask,
    setSelectedRemoteId,
    loadRemoteTasks,
    openRemoteTask
  };
}
function renderRemoteMcpList(state, onSelect) {
  const { remoteTasks, remoteCursor, remoteHasMore, remoteBusy, remoteError, selectedRemoteTask, setSelectedRemoteId, loadRemoteTasks } = state;
  return /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(import_jsx_runtime5.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "center" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { style: styles.sectionTitle, children: "\u8FDC\u7A0B MCP \u4EFB\u52A1" }),
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { style: { flex: "1" } }),
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", style: styles.smallButton, disabled: remoteBusy === "first", onClick: () => void loadRemoteTasks(null, false), children: "\u5237\u65B0" })
    ] }),
    remoteTasks.map((t) => /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
      "button",
      {
        type: "button",
        style: { ...styles.row, ...selectedRemoteTask?.taskId === t.taskId ? styles.rowSelected : null },
        "aria-pressed": selectedRemoteTask?.taskId === t.taskId ? "true" : "false",
        onClick: () => {
          setSelectedRemoteId(t.taskId);
          onSelect();
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("span", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { style: styles.rowTitle, title: t.title, children: extractTaskTitle(t.title) || "\u8FDC\u7A0B\u59D4\u6D3E\u4EFB\u52A1" }),
            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { children: statusLabel(t.status) })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { style: styles.rowMetaLine, children: [t.harness, displayModelName(t.model), t.effort ? `\u601D\u8003\u5F3A\u5EA6 ${t.effort}` : "", timeText(t.updatedAt)].filter(Boolean).join(" \xB7 ") })
        ]
      },
      t.taskId
    )),
    remoteBusy === "first" && !remoteTasks.length ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("p", { style: styles.note, children: "\u6B63\u5728\u8BFB\u53D6\u8FDC\u7A0B MCP \u4EFB\u52A1\u2026" }) : null,
    !remoteBusy && !remoteTasks.length && !remoteError ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u8FDC\u7A0B MCP \u4EFB\u52A1\u3002" }) : null,
    remoteHasMore ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", style: styles.smallButton, disabled: remoteBusy === "more", onClick: () => void loadRemoteTasks(remoteCursor, true), children: remoteBusy === "more" ? "\u52A0\u8F7D\u4E2D\u2026" : "\u52A0\u8F7D\u66F4\u591A" }) : null
  ] });
}
function renderRemoteMcpDetail(state) {
  const { remoteNotice, remoteError, remoteBusy, selectedRemoteTask, remoteOpeningId, loadRemoteTasks, openRemoteTask } = state;
  return /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(import_jsx_runtime5.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { style: styles.sectionTitle, children: "\u8FDC\u7A0B MCP \u4EFB\u52A1" }),
    remoteNotice ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("p", { style: styles.note, role: "status", children: remoteNotice }) : null,
    remoteError ? /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("p", { style: styles.error, role: "alert", children: remoteError }),
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", style: styles.smallButton, disabled: remoteBusy === "first", onClick: () => void loadRemoteTasks(null, false), children: "\u91CD\u8BD5" })
    ] }) : null,
    selectedRemoteTask ? /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { style: styles.card, children: [
      /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("b", { style: styles.rowTitle, title: selectedRemoteTask.title, children: extractTaskTitle(selectedRemoteTask.title) || "\u8FDC\u7A0B\u59D4\u6D3E\u4EFB\u52A1" }),
        /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { children: statusLabel(selectedRemoteTask.status) })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { style: styles.rowMeta, children: [selectedRemoteTask.harness, displayModelName(selectedRemoteTask.model), selectedRemoteTask.effort ? `\u601D\u8003\u5F3A\u5EA6 ${selectedRemoteTask.effort}` : "", timeText(selectedRemoteTask.updatedAt)].filter(Boolean).join(" \xB7 ") }),
      selectedRemoteTask.sessionId ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { style: { marginTop: "6px" }, children: /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", style: styles.smallButton, disabled: Boolean(remoteOpeningId), onClick: () => openRemoteTask(selectedRemoteTask), children: remoteOpeningId === selectedRemoteTask.taskId ? "\u6253\u5F00\u4E2D\u2026" : "\u6253\u5F00\u4F1A\u8BDD" }) }) : /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { style: { ...styles.rowMeta, marginTop: "6px" }, children: "\u5C1A\u65E0\u4F1A\u8BDD\u7F16\u53F7" })
    ] }) : !remoteBusy ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u8FDC\u7A0B MCP \u4EFB\u52A1\u3002" }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/conversation-view.tsx
var React6 = __toESM(require("react"), 1);
var import_jsx_runtime6 = require("react/jsx-runtime");
var BROADCAST_TARGET = "__broadcast__";
function extractBroadcastMentions(text, memberIds) {
  const found = [];
  for (const match of text.matchAll(/@([^\s@,，。；;!?！？:：]+)/g)) {
    const token = match[1];
    if (memberIds.includes(token) && !found.includes(token)) found.push(token);
  }
  return found;
}
function ContactHistory({ sessionId, name, peer, selectedId, onSelect, preview }) {
  const [contacts, setContacts] = React6.useState([]);
  const [messages, setMessages] = React6.useState([]);
  const [cursor, setCursor] = React6.useState("");
  const [error, setError] = React6.useState("");
  const [busy, setBusy] = React6.useState(true);
  const ticket = React6.useRef(0);
  const load = async (before = "") => {
    const current = ++ticket.current;
    setBusy(true);
    setError("");
    try {
      const path = "conversations?sessionId=" + encodeURIComponent(sessionId) + "&limit=" + (preview ? 3 : 50) + (peer ? "&peerId=" + encodeURIComponent(peer.peerId) : "") + (before ? "&cursor=" + encodeURIComponent(before) : "");
      const page = await withTimeout(huddleApi("GET", path), REQUEST_TIMEOUT_MS);
      if (ticket.current !== current) return;
      if (peer) {
        if (!Array.isArray(page.messages)) throw Error("\u65E0\u6CD5\u8BFB\u53D6\u6D88\u606F");
        const rows = page.messages;
        const newestFirst = [...rows].reverse();
        setMessages((prev) => before ? [...new Map([...prev, ...newestFirst].map((row) => [row.id, row])).values()] : newestFirst);
      } else {
        if (!Array.isArray(page.peers)) throw Error("\u65E0\u6CD5\u8BFB\u53D6\u8054\u7CFB\u4EBA");
        const rows = page.peers;
        setContacts((prev) => before ? [...new Map([...prev, ...rows].map((row) => [row.peerId, row])).values()] : rows);
      }
      setCursor(page.nextCursor || "");
    } catch (e) {
      if (ticket.current === current) setError(errorText(e));
    } finally {
      if (ticket.current === current) setBusy(false);
    }
  };
  React6.useEffect(() => {
    void load();
    return () => {
      ++ticket.current;
    };
  }, [sessionId, peer?.peerId]);
  const more = cursor && !preview ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: () => void load(cursor), children: peer ? "\u66F4\u65E9\u7684\u6D88\u606F" : "\u66F4\u591A\u8054\u7CFB\u4EBA" }) : null;
  return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { className: "cmc-huddle-contacts", children: [
    /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { style: { display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("b", { style: styles.rowTitle, children: peer ? name + " \u2194 " + peer.name : "\u6700\u8FD1\u8054\u7CFB" }),
      !preview || error ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: () => void load(), children: busy ? "\u52A0\u8F7D\u4E2D\u2026" : error ? "\u91CD\u8BD5" : "\u5237\u65B0" }) : null
    ] }),
    error && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "alert", style: styles.error, children: error }),
    !busy && !error && !(peer ? messages.length : contacts.length) && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: styles.note, children: "\u6682\u65E0\u5F80\u6765\u6D88\u606F" }),
    contacts.map((contact) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
      "button",
      {
        type: "button",
        className: "cmc-huddle-work-card" + (contact.peerId === selectedId ? " is-selected" : ""),
        onClick: () => onSelect?.(contact),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { className: "cmc-huddle-contact-title", children: [
            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: contact.name }),
            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { children: [
              contact.count,
              " \u6761"
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("time", { children: timeText(contact.createdAt) })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "cmc-huddle-work-note", children: contact.preview })
        ]
      },
      contact.peerId
    )),
    peer && messages.map((msg) => {
      const outbound = msg.direction === "outgoing";
      const status = msg.deliveryState === "processed" ? "\u5DF2\u5904\u7406" : msg.deliveryState === "replied" ? msg.processedAt ? "\u5DF2\u56DE\u590D \xB7 \u5DF2\u5904\u7406" : "\u5DF2\u56DE\u590D" : msg.deliveryState === "read" ? "\u5DF2\u8BFB" : msg.deliveryState === "injected" ? "\u5DF2\u6CE8\u5165" : msg.deliveryState === "replaced" ? "\u5DF2\u66FF\u6362" : msg.deliveryState === "failed" ? "\u5931\u8D25" : msg.deliveryState === "expired" ? "\u5DF2\u8FC7\u671F" : msg.state === "read" ? "\u5DF2\u8BFB" : "";
      return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("article", { title: timeTextSec(msg.createdAt), className: "cmc-huddle-message" + (outbound ? " is-out" : ""), children: [
        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "cmc-huddle-contact-title", children: [
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: outbound ? name : peer.name }),
          status ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { children: status }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "cmc-huddle-kind", children: msg.kind === "ask" ? "\u8BE2\u95EE" : msg.kind === "reply" ? "\u56DE\u590D" : msg.kind === "tell" ? "\u544A\u77E5" : "\u6D88\u606F" })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }, children: msg.text })
      ] }, msg.id);
    }),
    more
  ] });
}
function renderComposerCards(composerCardList, onDismiss) {
  if (!composerCardList.length) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("section", { "aria-label": "\u547D\u4EE4\u56DE\u6267", style: { padding: "0 16px", flex: "none", minWidth: "0" }, children: composerCardList.map((c) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { style: { borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))", padding: "6px 0", minWidth: "0" }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", minWidth: "0" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { style: { ...styles.rowTitle, fontWeight: 600 }, children: [
        c.kind,
        " \xB7 ",
        c.title
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: { ...styles.rowMeta, flex: "none" }, children: c.status === "ok" ? "\u5DF2\u786E\u8BA4" : c.status === "pending" ? "\u53D1\u9001\u4E2D\u2026" : "\u5931\u8D25" }),
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", style: styles.smallButton, "aria-label": "\u5173\u95ED\u56DE\u6267", onClick: () => onDismiss(c.id), children: "\u5173\u95ED" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: c.body })
  ] }, c.id)) });
}
function renderCommList(opts) {
  const {
    open,
    snapshot,
    commGroups,
    setCommGroups,
    setDetailOpen,
    commId,
    commName,
    commPeer,
    commSessions,
    commLabel,
    gitMountedSessionId,
    pickSession,
    contactGroups,
    selectedGroupId,
    selectGroupManually
  } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "cmc-huddle-agents-segments", role: "group", "aria-label": "\u901A\u4FE1\u8303\u56F4", children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "cmc-huddle-agents-segment", "aria-pressed": !commGroups, onClick: () => {
        setCommGroups(false);
        setDetailOpen(false);
      }, children: "\u4F1A\u8BDD" }),
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "cmc-huddle-agents-segment", "aria-pressed": commGroups, onClick: () => {
        setCommGroups(true);
        setDetailOpen(false);
      }, children: "\u534F\u4F5C\u7EC4" })
    ] }),
    !commGroups ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("select", { "aria-label": "\u67E5\u770B\u4F1A\u8BDD", style: { ...styles.input, width: "100%", margin: "8px 0" }, value: commId, onChange: (e) => pickSession(e.target.value), children: [
        commId && !snapshot?.agents.some((a) => a.sessionId === commId) && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("option", { value: commId, children: commName }),
        [...commSessions.values()].map((a) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("option", { value: a.sessionId, children: [
          commLabel(a),
          a.sessionId === gitMountedSessionId ? " \xB7 \u5F53\u524D" : ""
        ] }, a.sessionId))
      ] }),
      open && commId ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(ContactHistory, { sessionId: commId, name: commName, selectedId: commPeer?.peerId, onSelect: (peer) => pickSession(commId, peer) }, commId) : /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.note, children: "\u9009\u62E9\u4F1A\u8BDD" })
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
      contactGroups.map((group) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
        "button",
        {
          type: "button",
          style: { ...styles.row, ...selectedGroupId === group.groupId ? styles.rowSelected : null },
          "aria-pressed": selectedGroupId === group.groupId ? "true" : "false",
          onClick: () => {
            selectGroupManually(group.groupId);
            setDetailOpen(true);
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: styles.badge, children: kindLabel(group.kind) }),
              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: styles.rowTitle, title: group.title, children: extractTaskTitle(group.title) || group.title }),
              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { children: statusLabel(group.status) })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { style: styles.rowMetaLine, children: [
              activeMembers(group).length,
              " \u4E2A\u6210\u5458"
            ] })
          ]
        },
        group.groupId
      )),
      snapshot && !contactGroups.length ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u534F\u4F5C\u7EC4\u3002" }) : null
    ] })
  ] });
}
function renderCommDetail(opts) {
  const {
    open,
    view,
    commGroups,
    commPeer,
    commId,
    commName,
    hasContactGroup,
    selectedGroup,
    events,
    eventsCursor,
    eventsError,
    eventsBusy,
    loadEvents,
    focusedAgentId,
    agentNameById,
    commandRef,
    composerTarget,
    setComposerTarget,
    composerText,
    setComposerText,
    unavailable,
    submitComposer,
    cards,
    retryCard
  } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
    !commGroups ? open && view === "comm" && commPeer && commId ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(ContactHistory, { sessionId: commId, name: commName, peer: commPeer }, JSON.stringify([commId, commPeer.peerId])) : /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.note, children: "\u9009\u62E9\u8054\u7CFB\u4EBA" }) : /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { style: styles.sectionTitle, children: hasContactGroup && selectedGroup ? `\u901A\u4FE1 \xB7 ${extractTaskTitle(selectedGroup.title) || selectedGroup.title}` : "\u901A\u4FE1" }),
      !hasContactGroup || !selectedGroup ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.note, children: "\u9009\u62E9\u534F\u4F5C\u7EC4" }) : /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
        eventsError ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.error, role: "alert", children: eventsError }) : null,
        !events.length && !eventsBusy ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u6D88\u606F\u3002" }) : null,
        events.map((e) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { style: { margin: "6px 0" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("b", { children: e.fromAgentId === focusedAgentId ? "\u6211\u65B9" : e.fromAgentId ? agentNameById(e.fromAgentId) : "\u7CFB\u7EDF" }),
          e.toAgentId ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { children: [
            " \u2192 ",
            agentNameById(e.toAgentId)
          ] }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: styles.badge, children: eventKindLabel(e.kind) }),
          e.blindRoundId ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: styles.badge, title: e.blindRoundId, children: "\u76F2\u7B54" }) : null,
          e.mentions && e.mentions.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { style: styles.badge, title: e.mentions.map(agentNameById).join("\u3001"), children: [
            "@",
            e.mentions.length
          ] }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { style: styles.rowMeta, children: [
            " ",
            timeText(e.createdAt)
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { style: { display: "block", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }, children: e.text })
        ] }, e.id)),
        eventsCursor ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", style: styles.smallButton, disabled: eventsBusy, onClick: () => void loadEvents(selectedGroup.groupId, eventsCursor, true), children: "\u66F4\u65E9\u7684\u6D88\u606F" }) : null,
        selectedGroup.memberAgentIds.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
          "form",
          {
            style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "10px", borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))", paddingTop: "10px" },
            onSubmit: (e) => {
              e.preventDefault();
              submitComposer();
            },
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
                "select",
                {
                  "aria-label": "\u6D88\u606F\u76EE\u6807",
                  style: { ...styles.input, margin: 0 },
                  value: composerTarget,
                  onChange: (e) => setComposerTarget(e.target.value),
                  children: [
                    /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("option", { value: BROADCAST_TARGET, children: "\u7FA4\u64AD\uFF08\u4EC5\u5524\u9192 @\u63D0\u53CA\uFF09" }),
                    selectedGroup.memberAgentIds.map((id) => /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("option", { value: id, children: agentNameById(id) }, id))
                  ]
                }
              ),
              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
                "input",
                {
                  ref: commandRef,
                  "aria-label": "\u8054\u8C03\u547D\u4EE4\u8F93\u5165",
                  style: { ...styles.input, margin: 0, flex: "1 1 160px", minWidth: "0" },
                  placeholder: composerTarget === BROADCAST_TARGET ? "\u7FA4\u64AD\u6D88\u606F\uFF1A\u8F93\u5165 @\u6210\u5458ID \u4EC5\u5524\u9192\u88AB\u70B9\u540D\u8005\uFF0C\u5426\u5219\u4EC5\u8BB0\u5F55\u4E0D\u5524\u9192" : "/huddle @\u76EE\u6807 \u6D88\u606F\uFF0C\u6216 /delegate harness/model \u4EFB\u52A1\uFF0C\u6216\u7ED9\u6240\u9009\u76EE\u6807\u53D1\u6D88\u606F",
                  value: composerText,
                  onChange: (e) => setComposerText(e.target.value)
                }
              ),
              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "submit", style: styles.smallButton, disabled: unavailable || !composerText.trim(), children: "\u53D1\u9001" }),
              composerTarget === BROADCAST_TARGET && selectedGroup.memberAgentIds.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap", flexBasis: "100%" }, "aria-label": "\u5FEB\u6377\u70B9\u540D", children: selectedGroup.memberAgentIds.map((id) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
                "button",
                {
                  type: "button",
                  style: styles.smallButton,
                  onClick: () => {
                    const token = "@" + id;
                    if (!composerText.includes(token)) {
                      setComposerText((composerText ? composerText.trimEnd() + " " : "") + token + " ");
                    }
                  },
                  children: [
                    "@",
                    agentNameById(id)
                  ]
                },
                id
              )) }) : null
            ]
          }
        )
      ] })
    ] }),
    cards.length ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { style: { marginTop: "10px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { style: styles.sectionTitle, children: "\u547D\u4EE4\u56DE\u6267" }),
      cards.map((c) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("details", { style: { ...styles.card, marginBottom: "6px" }, open: c.status !== "ok", children: [
        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("summary", { children: [
          c.kind,
          " \xB7 ",
          c.title,
          " \xB7 ",
          c.status === "ok" ? "\u5DF2\u786E\u8BA4" : c.status === "pending" ? "\u53D1\u9001\u4E2D\u2026" : "\u5931\u8D25"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { style: styles.pre, children: c.body }),
        c.status === "error" && c.retryBody ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => retryCard(c), children: "\u7528\u540C\u4E00\u8BF7\u6C42\u91CD\u8BD5" }) : null
      ] }, c.id))
    ] }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/handoff-view.tsx
var React7 = __toESM(require("react"), 1);
var import_jsx_runtime7 = require("react/jsx-runtime");
function HandoffSection({ open, focusedAgent, focusedAgentId, snapshot, desktopConsole, onClosePanel }) {
  const [handoffTarget, setHandoffTarget] = React7.useState("");
  const [handoffText, setHandoffText] = React7.useState("");
  const [handoffPreview, setHandoffPreview] = React7.useState(null);
  const [sourceOptions, setSourceOptions] = React7.useState([]);
  const [handoffSourceId, setHandoffSourceId] = React7.useState("");
  const [sourceBusy, setSourceBusy] = React7.useState(false);
  const [sourceError, setSourceError] = React7.useState("");
  const [previewData, setPreviewData] = React7.useState(null);
  const [previewBusy, setPreviewBusy] = React7.useState(false);
  const [navBusy, setNavBusy] = React7.useState(false);
  const [navError, setNavError] = React7.useState("");
  const sourcesAttemptedRef = React7.useRef(false);
  const [modelOptions, setModelOptions] = React7.useState([]);
  const [catalogError, setCatalogError] = React7.useState("");
  const [catalogBusy, setCatalogBusy] = React7.useState(false);
  const [handoffRecord, setHandoffRecord] = React7.useState(null);
  const catalogAttemptedRef = React7.useRef(false);
  const [handoffResult, setHandoffResult] = React7.useState("");
  const [handoffBusy, setHandoffBusy] = React7.useState(false);
  const [submittedRequestId, setSubmittedRequestId] = React7.useState("");
  const [handoffUnknownLock, setHandoffUnknownLock] = React7.useState(false);
  const [handoffConflict, setHandoffConflict] = React7.useState(false);
  const previewTokenRef = React7.useRef(0);
  const handoffRequestRef = React7.useRef("");
  React7.useEffect(() => {
    setHandoffPreview(null);
    setHandoffResult("");
    setHandoffRecord(null);
    setPreviewData(null);
    setNavError("");
    setHandoffText(focusedAgent ? agentTaskTitle(focusedAgent) : "");
    if (!handoffUnknownLock && focusedAgent && isRealSession(focusedAgent) && focusedAgent.status === "idle") setHandoffSourceId(focusedAgent.sessionId);
    handoffRequestRef.current = "";
  }, [focusedAgentId]);
  const handoffOptions = filterHandoffTargets(
    modelOptions,
    sourceOptions.find((o) => o.id === handoffSourceId)?.harness || snapshot?.agents.find((a) => a.sessionId === handoffSourceId || a.agentId === handoffSourceId)?.harness || ""
  );
  const loadCatalog = React7.useCallback(async (force) => {
    if (catalogBusy) return;
    setCatalogBusy(true);
    setCatalogError("");
    try {
      const payload = await withTimeout(huddleApi("GET", "/api/cross-harness/models"), REQUEST_TIMEOUT_MS);
      setModelOptions((prev) => {
        const next = normalizeModelCatalog(payload, snapshot);
        return next.length ? next : prev;
      });
    } catch (e) {
      setCatalogError(errorText(e));
    } finally {
      setCatalogBusy(false);
    }
    void force;
  }, [snapshot, catalogBusy]);
  React7.useEffect(() => {
    if (!open || catalogAttemptedRef.current) return;
    catalogAttemptedRef.current = true;
    void loadCatalog(false);
  }, [open, loadCatalog]);
  const loadSources = async () => {
    if (sourceBusy) return;
    setSourceBusy(true);
    setSourceError("");
    try {
      const payload = await withTimeout(huddleApi("GET", "/api/threads?limit=30&subagents=running"), REQUEST_TIMEOUT_MS);
      const extra = sourceOptionFromAgent(focusedAgent);
      const next = normalizeSourceThreads(payload, extra);
      const enriched = next.map((o) => {
        if (o.harness) return o;
        const a = snapshot?.agents.find((x) => x.sessionId === o.id || x.agentId === o.id);
        return a?.harness ? { ...o, harness: a.harness } : o;
      });
      setSourceOptions(enriched);
      setHandoffSourceId((prev) => enriched.some((o) => o.id === prev) ? prev : extra?.id || enriched[0]?.id || "");
    } catch (e) {
      setSourceError(errorText(e));
    } finally {
      setSourceBusy(false);
    }
  };
  React7.useEffect(() => {
    if (!open || sourcesAttemptedRef.current) return;
    sourcesAttemptedRef.current = true;
    void loadSources();
  }, [open, focusedAgentId]);
  const selectedSource = sourceOptions.find((o) => o.id === handoffSourceId) || null;
  const invalidateHandoffPreview = () => {
    previewTokenRef.current += 1;
    setHandoffPreview(null);
    setPreviewData(null);
    setHandoffResult("");
    setNavError("");
    if (!handoffRecord && !handoffUnknownLock && !handoffConflict) {
      handoffRequestRef.current = "";
      setSubmittedRequestId("");
    }
  };
  const previewHandoff = () => {
    const target = handoffOptions.find((t) => t.model === handoffTarget);
    if (!selectedSource || !target || previewBusy || handoffUnknownLock) return;
    if (!desktopConsole) {
      setHandoffResult("\u63A5\u7EED\u9884\u89C8\u4EC5\u5141\u8BB8\u672C\u673A\u8C03\u7528\uFF1A\u8BF7\u5728\u684C\u9762\u7AEF\u8BFB\u53D6\u9884\u89C8\uFF08\u6D4F\u89C8\u5668\u8BF7\u6C42\u4F1A\u88AB\u670D\u52A1\u7AEF\u672C\u5730\u9650\u5236\u62D2\u7EDD\uFF09\u3002");
      return;
    }
    const token = ++previewTokenRef.current;
    const captured = { token, sourceId: selectedSource.id, targetModel: target.model };
    setPreviewBusy(true);
    setHandoffResult("");
    void (async () => {
      try {
        const data = await fetchHandoffPreview(captured.sourceId, captured.targetModel);
        if (isStaleHandoffPreview(captured, previewTokenRef.current, handoffSourceId, handoffTarget)) return;
        if (data.sourceThreadId && data.sourceThreadId !== captured.sourceId) return;
        setPreviewData(data);
        setHandoffPreview({ target, content: handoffText.trim() });
        setHandoffRecord(null);
        setNavError("");
        if (!handoffConflict) {
          handoffRequestRef.current = "";
          setSubmittedRequestId("");
        }
        setHandoffConflict(false);
      } catch (e) {
        if (isStaleHandoffPreview(captured, previewTokenRef.current, handoffSourceId, handoffTarget)) return;
        setPreviewData(null);
        setHandoffPreview(null);
        setHandoffResult("\u9884\u89C8\u5931\u8D25\uFF1A" + errorText(e));
      } finally {
        if (previewTokenRef.current === token) setPreviewBusy(false);
      }
    })();
  };
  const submitHandoff = () => {
    if (!selectedSource || !handoffPreview || !previewData || handoffBusy) return;
    if (!desktopConsole) {
      setHandoffResult("\u63A5\u7EED\u63A5\u53E3\u4EC5\u5141\u8BB8\u672C\u673A\u8C03\u7528\uFF1A\u8BF7\u5728\u684C\u9762\u7AEF\u53D1\u9001\uFF08\u6D4F\u89C8\u5668\u8BF7\u6C42\u4F1A\u88AB\u670D\u52A1\u7AEF\u672C\u5730\u9650\u5236\u62D2\u7EDD\uFF09\u3002");
      return;
    }
    if (previewData.sourceThreadId && previewData.sourceThreadId !== selectedSource.id) {
      setHandoffResult("\u9884\u89C8\u5DF2\u8FC7\u671F\uFF08\u6E90\u4F1A\u8BDD\u5DF2\u53D8\u66F4\uFF09\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
      setHandoffConflict(true);
      return;
    }
    if (previewData.targetModel && previewData.targetModel !== handoffPreview.target.model) {
      setHandoffResult("\u9884\u89C8\u5DF2\u8FC7\u671F\uFF08\u76EE\u6807\u6A21\u578B\u5DF2\u53D8\u66F4\uFF09\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
      setHandoffConflict(true);
      return;
    }
    if (!handoffRequestRef.current) handoffRequestRef.current = newRequestId("cmc-huddle-handoff");
    const requestId = handoffRequestRef.current;
    const preview = handoffPreview;
    const body = buildHandoffBody(
      selectedSource.id,
      preview.target,
      preview.content,
      requestId,
      previewData.previewHash || void 0,
      previewData.budgetBytes || void 0
    );
    setSubmittedRequestId(requestId);
    setHandoffBusy(true);
    setHandoffResult("");
    void (async () => {
      const outcome = await attemptHandoffSubmit(body);
      if (outcome.kind === "recorded") {
        setHandoffRecord(outcome.receipt);
        setSubmittedRequestId(outcome.receipt.requestId || requestId);
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setHandoffPreview(null);
        setPreviewData(null);
        handoffRequestRef.current = "";
      } else if (outcome.kind === "conflict") {
        setHandoffConflict(true);
        setHandoffUnknownLock(false);
        setHandoffPreview(null);
        setPreviewData(null);
        setHandoffResult(`\u53D1\u9001\u88AB\u62D2\u7EDD\uFF1A${outcome.error}\u3002\u8BF7\u91CD\u65B0\u9884\u89C8\u540E\u4ECD\u7528\u5F53\u524D\u8BF7\u6C42\u53F7\u63D0\u4EA4\u3002`);
      } else {
        setHandoffUnknownLock(true);
        setHandoffResult(`\u53D1\u9001\u7ED3\u679C\u672A\u77E5\uFF1A${outcome.error}\u3002\u8BF7\u6C42\u53F7 ${requestId} \u5DF2\u4FDD\u7559\uFF0C\u8BF7\u5148\u70B9\u300C\u67E5\u8BE2\u72B6\u6001\u300D\u6838\u5BF9\uFF0C\u4E0D\u8981\u6539\u8F93\u5165\u91CD\u53D1\u3002`);
      }
      setHandoffBusy(false);
    })();
  };
  const openTargetSession = () => {
    if (!handoffRecord?.childId || navBusy) return;
    setNavBusy(true);
    setNavError("");
    void (async () => {
      try {
        const result = await openHandoffChildSession(handoffRecord);
        if (result.ok) onClosePanel();
        else setNavError(result.error || "\u6253\u5F00\u76EE\u6807\u4F1A\u8BDD\u5931\u8D25\uFF0C\u4F1A\u8BDD\u672A\u6253\u5F00");
      } finally {
        setNavBusy(false);
      }
    })();
  };
  const queryHandoffStatus = () => {
    const requestId = handoffRecord?.requestId || submittedRequestId || handoffRequestRef.current;
    if (!requestId || !desktopConsole || handoffBusy) return;
    setHandoffBusy(true);
    void (async () => {
      const outcome = await attemptHandoffQuery(requestId);
      if (outcome.kind === "recorded") {
        setHandoffRecord(outcome.receipt);
        setSubmittedRequestId(outcome.receipt.requestId || requestId);
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setHandoffResult("");
      } else if (outcome.kind === "missing") {
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setSubmittedRequestId("");
        handoffRequestRef.current = "";
        setHandoffResult(`\u670D\u52A1\u7AEF\u65E0\u6B64\u63A5\u7EED\u8BB0\u5F55\uFF08${requestId}\uFF09\uFF0C\u53EF\u91CD\u65B0\u9884\u89C8\u540E\u63D0\u4EA4\u3002`);
      } else {
        setHandoffResult("\u67E5\u8BE2\u5931\u8D25\uFF1A" + outcome.error);
      }
      setHandoffBusy(false);
    })();
  };
  React7.useEffect(() => {
    const requestId = handoffRecord?.requestId || submittedRequestId;
    if (!open || !requestId) return;
    if (handoffRecord && handoffStateLabel(handoffRecord.state).terminal) return;
    if (!handoffRecord && !handoffUnknownLock && !handoffConflict) return;
    const timer = setInterval(() => {
      if (document.hidden || !desktopConsole) return;
      void attemptHandoffQuery(requestId).then((outcome) => {
        if (outcome.kind === "recorded") {
          setHandoffRecord(outcome.receipt);
          setSubmittedRequestId(outcome.receipt.requestId || requestId);
          setHandoffUnknownLock(false);
          setHandoffConflict(false);
        } else if (outcome.kind === "missing" && handoffUnknownLock) {
          setHandoffUnknownLock(false);
          setSubmittedRequestId("");
          handoffRequestRef.current = "";
          setHandoffResult(`\u670D\u52A1\u7AEF\u65E0\u6B64\u63A5\u7EED\u8BB0\u5F55\uFF08${requestId}\uFF09\uFF0C\u53EF\u91CD\u65B0\u9884\u89C8\u540E\u63D0\u4EA4\u3002`);
        }
      });
    }, 3e3);
    return () => clearInterval(timer);
  }, [open, handoffRecord?.requestId, handoffRecord?.state, submittedRequestId, handoffUnknownLock, handoffConflict, desktopConsole]);
  return /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("details", { style: styles.detailSection, children: [
    /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("summary", { style: styles.summary, children: "\u8DE8 Harness \u63A5\u7EED" }),
    /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("label", { style: { display: "block", marginTop: "6px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("span", { style: styles.rowMeta, children: "\u6E90\u4F1A\u8BDD" }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)(
        "select",
        {
          style: { ...styles.input, width: "100%" },
          "aria-label": "\u63A5\u7EED\u6E90\u4F1A\u8BDD",
          value: handoffSourceId,
          disabled: !sourceOptions.length || sourceBusy || previewBusy || handoffBusy || handoffUnknownLock,
          onChange: (e) => {
            setHandoffSourceId(e.target.value);
            invalidateHandoffPreview();
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("option", { value: "", children: sourceBusy ? "\u6B63\u5728\u8BFB\u53D6\u8FD1\u671F\u4F1A\u8BDD\u2026" : sourceOptions.length ? "\u8BF7\u9009\u62E9\u6E90\u4F1A\u8BDD" : "\u6682\u65E0\u53EF\u7528\u6E90\u4F1A\u8BDD" }),
            sourceOptions.map((o) => /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("option", { value: o.id, children: [
              o.title,
              o.harness ? " \xB7 " + o.harness : "",
              o.projectName ? " \xB7 " + o.projectName : "",
              o.status ? " \xB7 " + statusLabel(o.status) : ""
            ] }, o.id))
          ]
        }
      )
    ] }),
    sourceError ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.error, role: "alert", children: [
        "\u6E90\u4F1A\u8BDD\u8BFB\u53D6\u5931\u8D25\uFF1A",
        sourceError
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: sourceBusy, onClick: () => {
        sourcesAttemptedRef.current = false;
        void loadSources();
      }, children: "\u91CD\u65B0\u8BFB\u53D6\u6E90\u4F1A\u8BDD" })
    ] }) : null,
    !sourceBusy && !sourceOptions.length && !sourceError ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u5DF2\u7ED3\u675F\u7684\u5E26\u9879\u76EE\u4F1A\u8BDD\uFF1B\u5355\u804A\u5B8C\u6210\u4E00\u8F6E\u5BF9\u8BDD\u540E\u8FD9\u91CC\u4F1A\u81EA\u52A8\u5217\u51FA\u3002" }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("label", { style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("span", { style: styles.rowMeta, children: "\u76EE\u6807\u6A21\u578B" }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)(
        "select",
        {
          style: { ...styles.input, width: "100%" },
          "aria-label": "\u63A5\u7EED\u76EE\u6807\u6A21\u578B",
          value: handoffTarget,
          disabled: !handoffOptions.length || previewBusy || handoffBusy || handoffUnknownLock,
          onChange: (e) => {
            setHandoffTarget(e.target.value);
            invalidateHandoffPreview();
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("option", { value: "", children: catalogBusy ? "\u6B63\u5728\u8BFB\u53D6\u6A21\u578B\u76EE\u5F55\u2026" : handoffOptions.length ? "\u8BF7\u9009\u62E9\u76EE\u6807" : "\u6682\u65E0\u53EF\u7528\u76EE\u6807\u6A21\u578B" }),
            handoffOptions.map((t) => /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("option", { value: t.model, children: [
              t.harness ? t.harness + " \xB7 " : "",
              t.label,
              t.activeLabel ? `\uFF08\u6D3B\u52A8\u76EE\u6807\uFF1A${t.activeLabel}\uFF09` : ""
            ] }, t.model))
          ]
        }
      )
    ] }),
    catalogError ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.error, role: "alert", children: [
        "\u6A21\u578B\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25\uFF1A",
        catalogError
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: catalogBusy, onClick: () => {
        catalogAttemptedRef.current = false;
        void loadCatalog(true);
      }, children: "\u91CD\u65B0\u8BFB\u53D6\u76EE\u5F55" })
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("label", { style: { display: "block" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("span", { style: styles.rowMeta, children: "\u63A5\u7EED\u8BF4\u660E\uFF08\u53EF\u9009\uFF09" }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
        "input",
        {
          style: { ...styles.input, width: "100%" },
          "aria-label": "\u4EA4\u63A5\u5185\u5BB9",
          value: handoffText,
          placeholder: "\u7559\u7A7A\u5219\u7528\u670D\u52A1\u7AEF\u9ED8\u8BA4\u63A5\u7EED\u8BF4\u660E",
          disabled: previewBusy || handoffBusy || handoffUnknownLock,
          onChange: (e) => {
            setHandoffText(e.target.value);
            invalidateHandoffPreview();
          }
        }
      )
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: !selectedSource || !handoffTarget || previewBusy || handoffBusy || handoffUnknownLock, onClick: previewHandoff, children: previewBusy ? "\u8BFB\u53D6\u9884\u89C8\u4E2D\u2026" : "\u9884\u89C8\u4EA4\u63A5" }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: !handoffPreview || handoffBusy || !desktopConsole || handoffUnknownLock, title: !desktopConsole ? "\u63A5\u7EED\u63A5\u53E3\u4EC5\u5141\u8BB8\u672C\u673A\u8C03\u7528\uFF0C\u8BF7\u5728\u684C\u9762\u7AEF\u53D1\u9001" : handoffUnknownLock ? "\u7ED3\u679C\u672A\u77E5\uFF1A\u8BF7\u5148\u67E5\u8BE2\u72B6\u6001\u6838\u5BF9" : void 0, onClick: submitHandoff, children: handoffBusy ? "\u63D0\u4EA4\u4E2D\u2026" : "\u53D1\u9001\u4EA4\u63A5" }),
      canQueryHandoff(handoffRecord, submittedRequestId) ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: handoffBusy || !desktopConsole, onClick: queryHandoffStatus, children: "\u67E5\u8BE2\u72B6\u6001" }) : null
    ] }),
    !desktopConsole ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.note, children: "\u63A5\u7EED\u4E0E\u9884\u89C8\u63A5\u53E3\u4EC5\u5141\u8BB8\u672C\u673A\u8C03\u7528\uFF1A\u8BF7\u5728\u684C\u9762\u7AEF\u8FDB\u884C\u9884\u89C8\u3001\u53D1\u9001\u4E0E\u72B6\u6001\u67E5\u8BE2\u3002" }) : null,
    submittedRequestId && !handoffRecord ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.rowMeta, role: "status", children: [
      "\u5DF2\u63D0\u4EA4\u8BF7\u6C42\u53F7\uFF1A",
      submittedRequestId,
      handoffUnknownLock ? "\uFF08\u7ED3\u679C\u672A\u77E5\uFF0C\u8F93\u5165\u5DF2\u9501\u5B9A\uFF0C\u8BF7\u5148\u67E5\u8BE2\u72B6\u6001\u6838\u5BF9\uFF09" : handoffConflict ? "\uFF08\u9884\u89C8\u5DF2\u8FC7\u671F\uFF0C\u53EF\u91CD\u65B0\u9884\u89C8\u5E76\u7528\u540C\u4E00\u8BF7\u6C42\u53F7\u63D0\u4EA4\uFF09" : ""
    ] }) : null,
    handoffPreview && previewData ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { style: { ...styles.card, marginTop: "8px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.pre, children: [
        "\u6E90\uFF1A",
        selectedSource?.title || selectedSource?.id,
        " \u2192 \u76EE\u6807\uFF1A",
        handoffPreview.target.label,
        "\uFF08",
        handoffPreview.target.model,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.pre, children: [
        "\u63A5\u7EED\u8BF4\u660E\uFF1A",
        handoffPreview.content || "\uFF08\u672A\u586B\uFF0C\u670D\u52A1\u7AEF\u4F7F\u7528\u9ED8\u8BA4\u63A5\u7EED\u8BF4\u660E\uFF09"
      ] }),
      handoffPreview.target.effort ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.rowMeta, children: [
        "\u63A8\u7406\u5F3A\u5EA6\uFF1A\u76EE\u5F55\u9ED8\u8BA4 ",
        handoffPreview.target.effort
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.rowMeta, children: [
        "\u4EE5\u4E0B\u4E3A\u670D\u52A1\u7AEF\u5B9E\u9645\u5C06\u4EA4\u63A5\u7684\u6587\u672C\uFF08\u53EA\u8BFB\u9884\u89C8\uFF0C\u672A\u6D3E\u53D1\uFF09\uFF1A\u5DF2\u9009 ",
        previewData.selectedItemIds.length,
        " \u6761 \xB7 \u7701\u7565 ",
        previewData.omittedCount,
        " \u6761 \xB7 \u5171 ",
        previewData.itemCount,
        " \u6761 \xB7 \u9884\u7B97 ",
        previewData.budgetBytes,
        "B",
        previewData.coveredFrom ? ` \xB7 \u8986\u76D6 ${previewData.coveredFrom} \u2026 ${previewData.coveredTo}` : "",
        "\u3002"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("pre", { style: { ...styles.pre, maxHeight: "240px", overflow: "auto", margin: "6px 0" }, children: previewData.context }),
      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.rowMeta, children: "\u5C1A\u672A\u53D1\u9001\u3002\u70B9\u300C\u53D1\u9001\u4EA4\u63A5\u300D\u624D\u4F1A\u6309\u6B64\u9884\u89C8\u63D0\u4EA4\uFF08\u6E90\u6709\u65B0\u53D8\u5316\u65F6\u670D\u52A1\u7AEF\u4F1A\u62D2\u7EDD\u8FC7\u671F\u9884\u89C8\uFF09\u3002" })
    ] }) : null,
    handoffRecord ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { style: { ...styles.card, marginTop: "8px" }, role: "status", children: [
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.pre, children: [
        "\u670D\u52A1\u7AEF\u56DE\u6267\u72B6\u6001\uFF1A",
        handoffStateLabel(handoffRecord.state).label,
        "\uFF08\u539F\u59CB\u72B6\u6001\uFF1A",
        handoffRecord.state,
        "\uFF09"
      ] }),
      handoffRecord.taskId ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.rowMeta, children: [
        "\u4EFB\u52A1\uFF1A",
        handoffRecord.taskId
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.rowMeta, children: [
        "\u5386\u53F2\u8986\u76D6\uFF1A\u5DF2\u9009 ",
        handoffRecord.selectedCount,
        " \u6761 \xB7 \u7701\u7565 ",
        handoffRecord.omittedCount,
        " \u6761",
        handoffRecord.coveredFrom ? ` \xB7 ${handoffRecord.coveredFrom} \u2026 ${handoffRecord.coveredTo}` : "",
        " \xB7 \u9884\u7B97 ",
        handoffRecord.budgetBytes,
        "B"
      ] }),
      handoffRecord.error ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.error, role: "alert", children: handoffRecord.error }) : null,
      handoffRecord.childId ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", style: styles.smallButton, disabled: navBusy, onClick: openTargetSession, children: navBusy ? "\u6253\u5F00\u4E2D\u2026" : "\u6253\u5F00\u76EE\u6807\u4F1A\u8BDD" }),
          /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("span", { style: styles.rowMeta, children: handoffRecord.childId })
        ] }),
        navError ? /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("p", { style: styles.error, role: "alert", children: [
          "\u76EE\u6807\u4F1A\u8BDD\u672A\u6253\u5F00\uFF1A",
          navError
        ] }) : null
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.rowMeta, children: "\u5C1A\u65E0\u76EE\u6807\u4F1A\u8BDD\u7F16\u53F7\uFF08\u4EFB\u52A1\u672A\u8FD4\u56DE\u5B50\u4F1A\u8BDD\u65F6\u4E0D\u663E\u793A\u5165\u53E3\uFF09\u3002" })
    ] }) : null,
    handoffResult ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("p", { style: styles.error, role: "alert", children: handoffResult }) : null
  ] });
}

// plugins-src/@cmc/huddle/src/agents-view.tsx
var import_jsx_runtime8 = require("react/jsx-runtime");
function renderAgentsListPane(opts) {
  const {
    snapshot,
    stateError,
    unavailable,
    busyKey,
    statusFilter,
    setStatusFilter,
    agentQuery,
    setAgentQuery,
    agentsDisplay,
    changeAgentsDisplay,
    createOpen,
    setCreateOpen,
    createTitle,
    setCreateTitle,
    createMembers,
    toggleCreateMember,
    createRoom,
    scopedAgentsForAgentsView,
    activeGroupsNow,
    endedGroupsNow,
    historyOpen,
    soloVisibleForAgentsView,
    boardPartitions,
    boardEndedOpenEffective,
    setBoardEndedOpen,
    activityFeed,
    selectedGroupId,
    focusedAgentId,
    onSelectAgent,
    onSelectGroupHeader
  } = opts;
  const groupOfAgent = (agent) => {
    const groups = snapshot?.groups || [];
    return groups.find((g) => g.groupId === agent.groupId) || groups.find((g) => g.members.some((m) => m.agentId === agent.agentId) || g.memberAgentIds.includes(agent.agentId)) || null;
  };
  const agentRow = (agent, group) => {
    const selected = focusedAgentId === agent.agentId;
    const taskTitle = agentTaskTitle(agent);
    const charterText = agentCharterText(agent);
    const primary = agent.name ? agentLabel(agent) : taskTitle || agentLabel(agent);
    const actionText = agentListActionText(agent);
    const actionTime = agentActivityTimeText(agent);
    const stateKey = agent.terminalState || agent.status;
    const filesLine = agentFilesLine(agent);
    const displayName = agentDisplayName(agent);
    const nameText = agent.name ? "" : displayName && displayName !== primary ? displayName : "";
    const metaParts = [];
    if (nameText) metaParts.push(nameText);
    if (charterText && charterText !== primary) metaParts.push(`\u804C\u8D23\uFF1A${charterText}`);
    if (agent.harness) metaParts.push(agent.harness);
    const initiator = initiatorText(agent);
    if (initiator) metaParts.push(initiator);
    if (filesLine) metaParts.push(`\u6587\u4EF6 ${filesLine}`);
    const metaLine = metaParts.join(" \xB7 ");
    return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
      "button",
      {
        type: "button",
        className: `cmc-huddle-work-card${selected ? " is-selected" : ""}`,
        "aria-pressed": selected ? "true" : "false",
        "aria-label": `${primary}\uFF0C${agentCurrentActionLine(agent)}`,
        onClick: () => onSelectAgent(agent, group),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-title", children: primary }),
          /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-work-meta", children: [
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-state", "data-state": stateKey, children: agentStatusText(agent) }),
            actionText ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-progress", children: actionText }) : null,
            actionTime ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-time", children: actionTime }) : null
          ] }),
          metaLine ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-note", title: metaLine, children: metaLine }) : null
        ]
      },
      agent.agentId
    );
  };
  const activityFeedCard = (item, index) => {
    const agent = item.agent;
    const group = groupOfAgent(agent);
    const selected = focusedAgentId === agent.agentId;
    const stamp = timeTextSec(item.at) || timeText(item.at);
    const stateKey = agent.terminalState || agent.status;
    const filesLine = agentFilesLine(agent);
    const charterText = agentCharterText(agent);
    const metaParts = [];
    if (charterText && charterText !== agentLabel(agent)) metaParts.push(`\u804C\u8D23\uFF1A${charterText}`);
    const initiator = initiatorText(agent);
    if (initiator) metaParts.push(initiator);
    if (agent.projectName) metaParts.push(agent.projectName);
    if (filesLine) metaParts.push(`\u6587\u4EF6 ${filesLine}`);
    const metaLine = metaParts.join(" \xB7 ");
    return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
      "button",
      {
        type: "button",
        className: `cmc-huddle-work-card${selected ? " is-selected" : ""}`,
        "aria-pressed": selected ? "true" : "false",
        "aria-label": `${agentLabel(agent)}\uFF0C${item.text}${stamp ? `\uFF0C${stamp}` : ""}`,
        onClick: () => onSelectAgent(agent, group),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-title", children: agentLabel(agent) }),
          /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-work-meta", children: [
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-state", "data-state": stateKey, children: agentStatusText(agent) }),
            item.receipt ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-chip", children: "\u56DE\u6267" }) : null,
            stamp ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-time", children: stamp }) : null
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-activity-text", children: item.text }),
          metaLine ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-work-note", title: metaLine, children: metaLine }) : null
        ]
      },
      `${agent.agentId}-${item.receipt ? "receipt" : "activity"}-${index}`
    );
  };
  const groupWorkBlock = (group, directTerminal) => {
    const activeVisible = filterAgentsForAgentsView(activeMembers(group), statusFilter, agentQuery);
    const terminalVisible = filterAgentsForAgentsView(terminalMembers(group), statusFilter, agentQuery);
    if (!group.members.length) return null;
    if (!activeVisible.length && !terminalVisible.length) return null;
    const groupSelected = selectedGroupId === group.groupId;
    return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: "cmc-huddle-group-members", style: { marginTop: "12px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
        "button",
        {
          type: "button",
          className: "cmc-huddle-group-head",
          "aria-pressed": groupSelected ? "true" : "false",
          onClick: () => onSelectGroupHeader(group.groupId),
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-group-tags", children: [
              /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-chip", children: kindLabel(group.kind) }),
              /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: styles.rowTitle, title: group.title, children: extractTaskTitle(group.title) || group.title }),
              /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { className: "cmc-huddle-tag", children: statusLabel(group.status) })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-work-note", style: { marginTop: "2px" }, children: [
              activeMembers(group).length,
              " \u4E2A\u6210\u5458",
              terminalMembers(group).length ? ` \xB7 ${terminalMembers(group).length} \u5DF2\u7ED3\u675F` : "",
              group.steps ? ` \xB7 ${group.steps.done}/${group.steps.total} \u6B65` : ""
            ] })
          ]
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: "cmc-huddle-work-list", children: [
        activeVisible.map((m) => agentRow(m, group)),
        directTerminal ? terminalVisible.map((m) => agentRow(m, group)) : null
      ] }),
      !directTerminal && terminalVisible.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("details", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("summary", { className: "cmc-huddle-ended-summary", children: [
          terminalVisible.length,
          " \u4E2A\u5DF2\u7ED3\u675F\u6210\u5458"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-work-list", children: terminalVisible.map((m) => agentRow(m, group)) })
      ] }) : null
    ] }, group.groupId);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(import_jsx_runtime8.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: "cmc-huddle-toolbar", children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
        "select",
        {
          "aria-label": "\u72B6\u6001\u7B5B\u9009",
          style: { ...styles.input, margin: 0 },
          value: statusFilter,
          onChange: (e) => setStatusFilter(e.target.value),
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("option", { value: "all", children: "\u5168\u90E8\u72B6\u6001" }),
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("option", { value: "running", children: "\u6267\u884C\u4E2D" }),
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("option", { value: "waiting", children: "\u7B49\u5F85\u4E2D" }),
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("option", { value: "ended", children: "\u5DF2\u7ED3\u675F" })
          ]
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
        "input",
        {
          type: "text",
          "aria-label": "\u641C\u7D22\u6210\u5458",
          placeholder: "\u6210\u5458\u3001\u9879\u76EE\u6216\u6587\u4EF6",
          style: { ...styles.input, margin: 0, flex: "1 1 150px" },
          value: agentQuery,
          onChange: (e) => setAgentQuery(e.target.value)
        }
      ),
      agentQuery ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, "aria-label": "\u6E05\u9664\u641C\u7D22", onClick: () => setAgentQuery(""), children: "\u6E05\u9664" }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: "cmc-huddle-agents-segments", role: "group", "aria-label": "\u6210\u5458\u89C6\u56FE", children: [
      [["list", "\u5217\u8868"], ["board", "\u770B\u677F"], ["activity", "\u52A8\u6001"]].map(([m, label]) => /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
        "button",
        {
          type: "button",
          className: "cmc-huddle-agents-segment",
          "aria-pressed": agentsDisplay === m ? "true" : "false",
          onClick: () => changeAgentsDisplay(m),
          children: label
        },
        m
      )),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: { ...styles.smallButton, marginLeft: "auto" }, "aria-expanded": createOpen ? "true" : "false", disabled: unavailable, onClick: () => setCreateOpen(!createOpen), children: "\u65B0\u5EFA\u623F\u95F4" }),
      snapshot && (agentQuery.trim() || statusFilter !== "all") ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { style: styles.rowMeta, children: [
        "\u663E\u793A ",
        scopedAgentsForAgentsView.length,
        " \u4EBA"
      ] }) : null
    ] }),
    createOpen ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
      "form",
      {
        style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginBottom: "8px" },
        onSubmit: (e) => {
          e.preventDefault();
          createRoom();
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
            "input",
            {
              style: { ...styles.input, margin: 0, flex: "1 1 140px", minWidth: "0" },
              "aria-label": "\u623F\u95F4\u6807\u9898",
              required: true,
              value: createTitle,
              onChange: (e) => setCreateTitle(e.target.value)
            }
          ),
          (snapshot?.agents || []).map((a) => /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("label", { style: styles.rowMeta, children: [
            /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("input", { type: "checkbox", checked: createMembers.includes(a.agentId), onChange: () => toggleCreateMember(a.agentId) }),
            " ",
            agentLabel(a)
          ] }, a.agentId)),
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "submit", style: styles.smallButton, disabled: unavailable || busyKey === "create", children: "\u521B\u5EFA" })
        ]
      }
    ) : null,
    !snapshot ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.note, children: stateError ? "\u7F51\u5173\u79BB\u7EBF\u65F6\u534F\u4F5C\u53F0\u4E0D\u53EF\u7528\uFF0CDSH \u5355\u804A\u4E0E\u4F1A\u8BDD\u5217\u8868\u4E0D\u53D7\u5F71\u54CD\u3002" : "\u6B63\u5728\u8BFB\u53D6\u534F\u4F5C\u53F0\u2026" }) : null,
    agentsDisplay === "list" ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(import_jsx_runtime8.Fragment, { children: [
      activeGroupsNow.map((group) => groupWorkBlock(group, false)),
      snapshot && !scopedAgentsForAgentsView.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { className: "cmc-huddle-empty", children: agentQuery.trim() || statusFilter !== "all" ? "\u6CA1\u6709\u7B26\u5408\u5F53\u524D\u7B5B\u9009\u7684\u6210\u5458\u3002" : "\u6682\u65E0\u6210\u5458\u5FEB\u7167\u3002" }) : null,
      soloVisibleForAgentsView.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(import_jsx_runtime8.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { style: styles.sectionTitle, children: "\u72EC\u7ACB\u8FD0\u884C" }),
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-work-list", children: soloVisibleForAgentsView.map((a) => agentRow(a, null)) })
      ] }) : null,
      endedGroupsNow.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("details", { open: historyOpen, style: { marginTop: "16px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("summary", { className: "cmc-huddle-ended-summary", style: { fontWeight: 600 }, children: [
          endedGroupsNow.length,
          " \u4E2A\u5DF2\u7ED3\u675F\u7EC4 \xB7 \u5386\u53F2"
        ] }),
        endedGroupsNow.map((group) => groupWorkBlock(group, true))
      ] }) : null
    ] }) : null,
    agentsDisplay === "board" && snapshot ? !scopedAgentsForAgentsView.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { className: "cmc-huddle-empty", children: "\u6CA1\u6709\u7B26\u5408\u5F53\u524D\u7B5B\u9009\u7684\u6210\u5458\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-board", children: /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: "cmc-huddle-board-grid", children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("section", { className: "cmc-huddle-board-col", "aria-label": `\u6267\u884C\u4E2D ${boardPartitions.running.length} \u4EBA`, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-board-col-title", children: [
          "\u6267\u884C\u4E2D \xB7 ",
          boardPartitions.running.length
        ] }),
        boardPartitions.running.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-board-cards", children: boardPartitions.running.map((a) => agentRow(a, groupOfAgent(a))) }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.rowMeta, children: "\u6682\u65E0\u6267\u884C\u4E2D\u6210\u5458\u3002" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("section", { className: "cmc-huddle-board-col", "aria-label": `\u7B49\u5F85\u4E2D ${boardPartitions.waiting.length} \u4EBA`, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { className: "cmc-huddle-board-col-title", children: [
          "\u7B49\u5F85\u4E2D \xB7 ",
          boardPartitions.waiting.length
        ] }),
        boardPartitions.waiting.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-board-cards", children: boardPartitions.waiting.map((a) => agentRow(a, groupOfAgent(a))) }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.rowMeta, children: "\u6682\u65E0\u7B49\u5F85\u4E2D\u6210\u5458\u3002" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("section", { className: "cmc-huddle-board-col", "aria-label": `\u5DF2\u7ED3\u675F ${boardPartitions.ended.length} \u4EBA`, children: /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("details", { open: boardEndedOpenEffective, onToggle: (e) => setBoardEndedOpen(e.currentTarget.open), children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("summary", { className: "cmc-huddle-board-col-title", children: [
          "\u5DF2\u7ED3\u675F \xB7 ",
          boardPartitions.ended.length
        ] }),
        boardPartitions.ended.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-board-cards", children: boardPartitions.ended.map((a) => agentRow(a, groupOfAgent(a))) }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.rowMeta, children: "\u6682\u65E0\u5DF2\u7ED3\u675F\u6210\u5458\u3002" })
      ] }) })
    ] }) }) : null,
    agentsDisplay === "activity" && snapshot ? !scopedAgentsForAgentsView.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { className: "cmc-huddle-empty", children: "\u6CA1\u6709\u7B26\u5408\u5F53\u524D\u7B5B\u9009\u7684\u6210\u5458\u3002" }) : !activityFeed.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u6700\u8FD1\u52A8\u6001\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { className: "cmc-huddle-activity-feed", children: activityFeed.map((item, i) => activityFeedCard(item, i)) }) : null
  ] });
}
function renderAgentDetail(opts) {
  const {
    agent,
    open,
    view,
    detailOpen,
    snapshot,
    focusedAgent,
    focusedAgentId,
    selectedGroup,
    panelIds,
    usageState,
    unavailable,
    busyKey,
    agentActionBusy,
    desktopConsole,
    roleDraft,
    setRoleDraft,
    saveRole,
    patchMembers,
    confirmDissolve,
    setConfirmDissolve,
    dissolveGroup,
    changes,
    changesError,
    changesBusy,
    diffBusyPath,
    expandedPaths,
    loadChanges,
    loadChangeDiff,
    runAgentAction,
    openSession,
    togglePanel,
    commLabel,
    onSelectContactPeer,
    onClosePanel
  } = opts;
  const taskTitle = agentTaskTitle(agent);
  const charterText = agentCharterText(agent);
  const doing = agentDoingText(agent);
  const parentId = parentSessionIdOf(agent);
  const changed = agentChangedFiles(agent);
  const inPanel = panelIds.includes(agent.agentId);
  const usageText = focusedAgentId === agent.agentId ? usageLine(usageState) : "";
  const displayName = agentDisplayName(agent);
  const titleIsTask = Boolean(taskTitle) && !agent.name && Boolean(displayName) && (taskTitle === displayName || taskTitle.startsWith(displayName));
  const headerTitle = titleIsTask ? taskTitle : agentLabel(agent);
  return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { children: [
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "flex-start", minWidth: "0" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: { ...styles.statusDot, background: agentStatusDotColor(agent) }, "aria-hidden": "true" }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("b", { style: { ...styles.rowTitle, fontSize: "14px" }, title: agent.agentId, children: headerTitle }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: { flex: "none" }, children: agentStatusText(agent) })
    ] }),
    charterText && charterText !== headerTitle ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("p", { style: { ...styles.taskTitle, fontSize: "13px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: styles.rowMeta, children: "\u804C\u8D23\uFF1A" }),
      charterText
    ] }) : taskTitle && !charterText && !titleIsTask && taskTitle !== displayName && taskTitle !== headerTitle ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("p", { style: { ...styles.taskTitle, fontSize: "13px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: styles.rowMeta, children: "\u4EFB\u52A1\u76EE\u6807\uFF1A" }),
      taskTitle
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(DetailLiveProgress, { agent }, agent.sessionId || agent.agentId),
    open && view === "agents" && detailOpen && isRealSession(agent) && /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
      ContactHistory,
      {
        sessionId: agent.sessionId,
        name: commLabel(agent),
        preview: true,
        onSelect: (peer) => onSelectContactPeer(agent.sessionId, peer)
      },
      agent.sessionId
    ),
    agent.externalMail?.map((line, index) => /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "4px 0", overflowWrap: "anywhere" }, children: line }, index)),
    !taskTitle && !doing ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: agentTaskInfoText(agent) }) : null,
    agentMetaLine(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: agentMetaLine(agent) }) : null,
    parentId ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("button", { type: "button", style: styles.inlineButton, title: agent.initiator?.label || "\u7236\u4F1A\u8BDD", onClick: () => openSession(parentId), children: [
      "\u7531 ",
      agent.initiator?.label || "\u7236\u4F1A\u8BDD",
      " \u53D1\u8D77"
    ] }) : agent.initiator && initiatorText(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: initiatorText(agent) }) : null,
    blockingText(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: blockingText(agent) }) : null,
    dependencyText(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: dependencyText(agent) }) : null,
    agent.terminalState ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [agent.resultSummary || "\u5DF2\u7ED3\u675F\uFF08\u65E0\u7ED3\u679C\u6458\u8981\uFF09", formatDurationMs(agent.durationMs) ? `\u8017\u65F6 ${formatDurationMs(agent.durationMs)}` : "", agent.endedAt ? `\u7ED3\u675F ${timeText(agent.endedAt)}` : ""].filter(Boolean).join(" \xB7 ") }) : null,
    agentTimeText(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: agentTimeText(agent) }) : null,
    usageText ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      "\u7528\u91CF ",
      usageText
    ] }) : null,
    changed.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { marginTop: "4px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: "\u6D89\u53CA\u6587\u4EF6" }),
      changed.map((f) => /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: { ...styles.rowMetaLine, paddingLeft: "2px" }, title: f, children: f }, f))
    ] }) : null,
    agent.workspace ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMetaLine, marginTop: "4px" }, title: agent.workspace, children: agent.workspace }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginTop: "6px" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(AgentActionControls, { agent, disabled: unavailable, busyAction: agentActionBusy, onAction: runAgentAction }, agent.agentId),
      isRealSession(agent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => openSession(agent.sessionId), children: "\u6253\u5F00\u4F1A\u8BDD" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => togglePanel(agent.agentId), children: inPanel ? "\u79FB\u9664\u76D1\u770B" : "\u52A0\u5165\u76D1\u770B" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("details", { style: styles.detailSection, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("summary", { style: styles.summary, children: "\u64CD\u4F5C" }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("label", { style: { display: "block", marginTop: "6px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: styles.rowMeta, children: "\u89D2\u8272\u58F0\u660E" }),
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("input", { style: { ...styles.input, width: "100%" }, "aria-label": "\u89D2\u8272\u58F0\u660E", value: roleDraft, onChange: (e) => setRoleDraft(e.target.value), placeholder: "\u5982\uFF1A\u5B9E\u73B0\u8005" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: unavailable || busyKey === "role" || !roleDraft.trim() || roleDraft.trim() === focusedAgent?.role, onClick: saveRole, children: "\u4FDD\u5B58\u89D2\u8272" }),
        selectedGroup?.kind === "huddle" && !selectedGroup.memberAgentIds.includes(agent.agentId) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: unavailable || busyKey === "members", onClick: () => patchMembers([agent.agentId], []), children: "\u52A0\u5165\u5F53\u524D\u7EC4" }) : null,
        selectedGroup?.kind === "huddle" && selectedGroup.memberAgentIds.includes(agent.agentId) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: unavailable || busyKey === "members", onClick: () => patchMembers([], [agent.agentId]), children: "\u79FB\u51FA\u5F53\u524D\u7EC4" }) : null,
        selectedGroup?.kind === "huddle" ? confirmDissolve ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { style: { display: "flex", gap: "6px" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: busyKey === "dissolve", onClick: dissolveGroup, children: "\u786E\u8BA4\u89E3\u6563" }),
          /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => setConfirmDissolve(false), children: "\u53D6\u6D88" })
        ] }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: unavailable, onClick: () => setConfirmDissolve(true), children: "\u89E3\u6563\u623F\u95F4" }) : null
      ] }),
      selectedGroup?.kind === "workflow" || selectedGroup?.kind === "batch" ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.note, children: "\u5DE5\u4F5C\u6D41/\u6279\u6B21\u6210\u5458\u7531\u8FD0\u884C\u51B3\u5B9A\uFF0C\u4E0D\u80FD\u624B\u52A8\u52A0\u5165\u6216\u79FB\u51FA\u3002" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { style: styles.sectionTitle, children: "\u5DE5\u4F5C\u533A\u6539\u52A8" }),
      focusedAgent && isRealSession(focusedAgent) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: changesBusy || busyKey === "changes", onClick: loadChanges, children: changesBusy ? "\u8BFB\u53D6\u4E2D\u2026" : "\u52A0\u8F7D\u6539\u52A8" }),
        changesError ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.error, role: "alert", children: changesError }) : null,
        !changesBusy && !changes.length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.note, children: "\u5C1A\u672A\u52A0\u8F7D\uFF0C\u6216\u6700\u8FD1\u4E09\u8F6E\u6CA1\u6709\u6587\u4EF6\u6539\u52A8\u3002" }) : null,
        changes.map((c) => /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { margin: "4px 0" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("button", { type: "button", style: { ...styles.smallButton, border: "0", padding: "1px 2px" }, "aria-expanded": expandedPaths[c.path] ? "true" : "false", onClick: () => loadChangeDiff(c), children: [
            expandedPaths[c.path] ? "\u25BE " : "\u25B8 ",
            c.path
          ] }),
          expandedPaths[c.path] ? diffBusyPath === c.path ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.rowMeta, children: "\u6B63\u5728\u8BFB\u53D6 diff\u2026" }) : c.diff ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("pre", { style: { ...styles.pre, maxHeight: "220px", overflow: "auto", margin: "4px 0" }, children: c.diff }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.rowMeta, children: "\u8BE5\u6587\u4EF6\u6682\u65E0 diff \u6587\u672C\u3002" }) : null
        ] }, c.path))
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: styles.note, children: "\u5F53\u524D Agent \u6CA1\u6709\u771F\u5B9E\u4F1A\u8BDD\u65F6\u65E0\u6CD5\u8BFB\u53D6\u6539\u52A8\u3002" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
      HandoffSection,
      {
        open,
        focusedAgent,
        focusedAgentId,
        snapshot,
        desktopConsole,
        onClosePanel
      }
    )
  ] }, agent.agentId);
}
function renderGroupDetail(opts) {
  const { group, unavailable, busyKey, confirmDissolve, setConfirmDissolve, dissolveGroup } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { children: [
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { style: styles.badge, children: kindLabel(group.kind) }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("b", { style: styles.rowTitle, title: group.title, children: extractTaskTitle(group.title) || group.title }),
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("span", { children: statusLabel(group.status) })
    ] }),
    stepsBar(group),
    stepsQuotaText(group) ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: stepsQuotaText(group) }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      activeMembers(group).length,
      " \u4E2A\u6210\u5458",
      terminalMembers(group).length ? ` \xB7 ${terminalMembers(group).length} \u5DF2\u7ED3\u675F` : ""
    ] }),
    (group.artifacts || []).length ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(import_jsx_runtime8.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("div", { style: styles.sectionTitle, children: "\u5171\u4EAB\u5DE5\u4EF6" }),
      (group.artifacts || []).map((a) => /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
        artifactSummaryText(a),
        a.files.length ? ` \xB7 ${filesSummary(a.files)}` : "",
        a.updatedAt ? ` \xB7 ${timeText(a.updatedAt)}` : ""
      ] }, a.artifactId))
    ] }) : null,
    group.kind === "huddle" ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("details", { style: styles.detailSection, children: [
      /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("summary", { style: styles.summary, children: "\u64CD\u4F5C" }),
      confirmDissolve ? /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("span", { style: { display: "flex", gap: "6px", marginTop: "6px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: busyKey === "dissolve", onClick: dissolveGroup, children: "\u786E\u8BA4\u89E3\u6563" }),
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => setConfirmDissolve(false), children: "\u53D6\u6D88" })
      ] }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", style: styles.smallButton, disabled: unavailable, onClick: () => setConfirmDissolve(true), children: "\u89E3\u6563\u623F\u95F4" })
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("p", { style: { ...styles.rowMeta, marginTop: "6px" }, children: "\u5DE5\u4F5C\u6D41/\u6279\u6B21\u6210\u5458\u7531\u8FD0\u884C\u51B3\u5B9A" })
  ] }, group.groupId);
}

// plugins-src/@cmc/huddle/src/task-views.tsx
var import_jsx_runtime9 = require("react/jsx-runtime");
function renderWorkflowList(opts) {
  const { snapshot, workflowGroupsNow, selectedWorkflowGroup, onSelectGroup } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u5DE5\u4F5C\u6D41/\u6279\u6B21" }),
    workflowGroupsNow.map((group) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(
      "button",
      {
        type: "button",
        style: { ...styles.row, ...selectedWorkflowGroup?.groupId === group.groupId ? styles.rowSelected : null },
        "aria-pressed": selectedWorkflowGroup?.groupId === group.groupId ? "true" : "false",
        onClick: () => onSelectGroup(group.groupId),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("span", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.badge, children: kindLabel(group.kind) }),
            /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowTitle, title: group.title, children: extractTaskTitle(group.title) || group.title }),
            /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { children: statusLabel(group.status) })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowMetaLine, children: group.steps ? `${group.steps.done}/${group.steps.total} \u6B65` : `${activeMembers(group).length} \u4E2A\u6210\u5458` })
        ]
      },
      group.groupId
    )),
    snapshot && !workflowGroupsNow.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u5DE5\u4F5C\u6D41\u6216\u6279\u6B21\u7EC4\u3002" }) : null
  ] });
}
function renderWorkflowDetail(selectedWorkflowGroup) {
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u5DE5\u4F5C\u6D41\u89C6\u56FE" }),
    !selectedWorkflowGroup ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u5DE5\u4F5C\u6D41\u6216\u6279\u6B21\u7EC4\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.badge, children: kindLabel(selectedWorkflowGroup.kind) }),
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("b", { style: styles.rowTitle, title: selectedWorkflowGroup.title, children: extractTaskTitle(selectedWorkflowGroup.title) || selectedWorkflowGroup.title }),
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { children: statusLabel(selectedWorkflowGroup.status) })
      ] }),
      stepsBar(selectedWorkflowGroup),
      stepsQuotaText(selectedWorkflowGroup) ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.rowMeta, children: stepsQuotaText(selectedWorkflowGroup) }) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u8BE5\u7EC4\u6682\u65E0\u5FEB\u7167\u6B65\u6570\u6570\u636E\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u4F9D\u8D56\u62D3\u6251" }),
      selectedWorkflowGroup.members.map(dependencyText).filter(Boolean).length ? selectedWorkflowGroup.members.map(dependencyText).filter(Boolean).map((d) => /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: d }, d)) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u5FEB\u7167\u4F9D\u8D56\u6570\u636E\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u963B\u585E\u539F\u56E0" }),
      selectedWorkflowGroup.members.filter((m) => !m.terminalState && blockingText(m)).length ? selectedWorkflowGroup.members.filter((m) => !m.terminalState && blockingText(m)).map((m) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
        agentLabel(m),
        "\uFF1A",
        blockingText(m)
      ] }, m.agentId)) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u963B\u585E\u6210\u5458\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u5171\u4EAB\u5DE5\u4EF6" }),
      (selectedWorkflowGroup.artifacts || []).length ? (selectedWorkflowGroup.artifacts || []).map((a) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
        artifactSummaryText(a),
        a.files.length ? ` \xB7 ${filesSummary(a.files)}` : "",
        a.updatedAt ? ` \xB7 ${timeText(a.updatedAt)}` : ""
      ] }, a.artifactId)) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0\u5171\u4EAB\u5DE5\u4EF6\u3002" })
    ] })
  ] });
}
function renderResourcesList(opts) {
  const { snapshot, writeLeasesCount, leaseConflictsCount, queuedCount } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u6982\u89C8" }),
    /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      "\u8FD0\u884C ",
      snapshot?.counts.running ?? "\u2014",
      " \xB7 \u5F85\u5BA1\u6279 ",
      snapshot?.counts.pendingInteractions ?? "\u2014"
    ] }),
    writeLeasesCount ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      "\u6D3B\u8DC3\u5199\u5165\u79DF\u7EA6 ",
      writeLeasesCount
    ] }) : null,
    leaseConflictsCount ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      "\u79DF\u7EA6\u51B2\u7A81 ",
      leaseConflictsCount
    ] }) : null,
    queuedCount ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
      "\u6392\u961F\u6210\u5458 ",
      queuedCount
    ] }) : null
  ] });
}
function renderResourcesDetail(opts) {
  const { writeLeasesNow, leaseConflictsNow, queuedNow, durationsNow } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u8D44\u6E90\u89C6\u56FE" }),
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(HuddleMessageSettings, {}),
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(ConcurrencySettings, {}),
    writeLeasesNow.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u6D3B\u8DC3\u5199\u5165\u79DF\u7EA6" }),
      writeLeasesNow.map(({ lease, groupId, holderLabel }) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMetaLine, margin: "2px 0" }, title: lease.path, children: [
        lease.path,
        holderLabel ? ` \xB7 ${holderLabel}` : "",
        lease.kind ? ` \xB7 ${lease.kind}` : "",
        lease.expiresAt ? ` \xB7 \u5230\u671F ${timeText(lease.expiresAt)}` : "",
        groupId ? ` \xB7 ${groupId}` : ""
      ] }, lease.leaseId || lease.path))
    ] }) : null,
    leaseConflictsNow.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u79DF\u7EA6\u51B2\u7A81" }),
      leaseConflictsNow.map(({ agent, conflict }) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { margin: "2px 0", overflowWrap: "anywhere" }, role: "alert", children: [
        agentLabel(agent),
        " \u7B49\u5F85\u79DF\u7EA6\uFF1A",
        conflict.path,
        conflict.holderLabel ? `\uFF08${conflict.holderLabel} \u5360\u7528\uFF09` : conflict.holderTaskId ? `\uFF08${conflict.holderTaskId} \u5360\u7528\uFF09` : "",
        conflict.expiresAt ? ` \xB7 \u5230\u671F ${timeText(conflict.expiresAt)}` : ""
      ] }, agent.agentId))
    ] }) : null,
    queuedNow.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u6392\u961F\u6210\u5458" }),
      queuedNow.map((a) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0", overflowWrap: "anywhere" }, children: [
        agentLabel(a),
        queueText(a) ? ` \xB7 ${queueText(a)}` : "",
        a.groupId ? ` \xB7 ${a.groupId}` : ""
      ] }, a.agentId))
    ] }) : null,
    durationsNow.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u8017\u65F6\uFF08\u5FEB\u7167\u5B9E\u6D4B\uFF09" }),
      durationsNow.map((a) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: { ...styles.rowMeta, margin: "2px 0" }, children: [
        agentLabel(a),
        " \xB7 \u8017\u65F6 ",
        formatDurationMs(a.durationMs),
        a.terminalState ? ` \xB7 ${agentStatusText(a)}` : ""
      ] }, a.agentId))
    ] }) : null
  ] });
}
function renderSplitList(opts) {
  const { snapshot, panelsCount, panelIds, onFocusAgent, togglePanel } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: styles.sectionTitle, children: [
      "\u76D1\u770B\uFF08",
      panelsCount,
      "/",
      MAX_PANELS,
      "\uFF09"
    ] }),
    (snapshot?.agents || []).map((a) => {
      const inPanel = panelIds.includes(a.agentId);
      const panelFull = !inPanel && panelIds.length >= MAX_PANELS;
      return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: { display: "flex", gap: "4px", alignItems: "flex-start" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(
          "button",
          {
            type: "button",
            style: { ...styles.row, flex: "1", minWidth: "0" },
            onClick: () => onFocusAgent(a.agentId),
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowTitle, title: a.agentId, children: agentTaskTitle(a) || agentLabel(a) }),
              /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowMetaLine, children: agentCurrentActionLine(a) })
            ]
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("label", { style: { ...styles.rowMeta, display: "flex", gap: "2px", alignItems: "center", paddingTop: "8px" }, title: panelFull ? `\u76D1\u770B\u9762\u677F\u6700\u591A ${MAX_PANELS} \u8DEF` : "\u52A0\u5165\u76D1\u770B", children: [
          /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("input", { type: "checkbox", checked: inPanel, disabled: panelFull, onChange: () => togglePanel(a.agentId) }),
          "\u76D1\u770B"
        ] })
      ] }, a.agentId);
    }),
    snapshot && !(snapshot.agents || []).length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.note, children: "\u6682\u65E0 Agent\u3002" }) : null
  ] });
}
function renderSplitDetail(opts) {
  const { view, panels, openSession, togglePanel } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: styles.sectionTitle, children: [
      "\u76D1\u770B\u9762\u677F\uFF08",
      panels.length,
      "/",
      MAX_PANELS,
      "\uFF09"
    ] }),
    panels.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.panelGrid, children: panels.map((a) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: styles.card, children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("b", { style: styles.rowTitle, title: a.agentId, children: agentLabel(a) }),
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { children: agentStatusText(a) })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.rowMetaLine, children: agentMetaLine(a) }),
      agentDoingText(a) ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("p", { style: styles.pre, children: agentDoingText(a) }) : null,
      a.waitingSince ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: styles.rowMeta, children: [
        "\u7B49\u5F85\u81EA ",
        timeText(a.waitingSince)
      ] }) : null,
      view === "split" && isRealSession(a) ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(PanelTail, { sessionId: a.sessionId }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" }, children: [
        isRealSession(a) ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => openSession(a.sessionId), children: "\u6253\u5F00\u5355\u804A" }) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowMeta, title: "\u8BE5\u8282\u70B9\u5C1A\u65E0\u771F\u5B9E\u4F1A\u8BDD", children: "\u65E0\u771F\u5B9E\u4F1A\u8BDD" }),
        /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => togglePanel(a.agentId), children: "\u79FB\u9664\u9762\u677F" })
      ] })
    ] }, a.agentId)) }) : /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: styles.note, children: [
      "\u5728\u5217\u8868\u52FE\u9009\u300C\u76D1\u770B\u300D\u628A\u6210\u5458\u653E\u8FDB\u5206\u5C4F\uFF08\u6700\u591A ",
      MAX_PANELS,
      " \u8DEF\uFF09\u3002"
    ] })
  ] });
}
function renderPendingList(opts) {
  const {
    snapshot,
    inspectorScope,
    setInspectorScope,
    pendingVisible,
    selectedPendingItem,
    agentNameById,
    onSelectPending
  } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "center" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u5F85\u5BA1\u6279" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: { flex: "1" } }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("button", { type: "button", style: { ...styles.tab, ...inspectorScope === "global" ? styles.tabActive : null }, "aria-pressed": inspectorScope === "global" ? "true" : "false", onClick: () => setInspectorScope("global"), children: "\u5168\u5C40" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("button", { type: "button", style: { ...styles.tab, ...inspectorScope === "group" ? styles.tabActive : null }, "aria-pressed": inspectorScope === "group" ? "true" : "false", onClick: () => setInspectorScope("group"), children: "\u4EC5\u5F53\u524D\u7EC4" })
    ] }),
    pendingVisible.map((item) => /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(
      "button",
      {
        type: "button",
        style: { ...styles.row, ...selectedPendingItem?.requestId === item.requestId ? styles.rowSelected : null },
        "aria-pressed": selectedPendingItem?.requestId === item.requestId ? "true" : "false",
        onClick: () => onSelectPending(item.requestId),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowTitle, title: item.summary, children: item.summary }),
          /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { style: styles.rowMetaLine, children: [agentNameById(item.agentId), item.projectName, timeText(item.createdAt)].filter(Boolean).join(" \xB7 ") })
        ]
      },
      item.requestId
    )),
    snapshot && !pendingVisible.length ? /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: styles.note, children: [
      "\u6CA1\u6709",
      inspectorScope === "group" ? "\u5F53\u524D\u7EC4\u7684" : "",
      "\u5F85\u5BA1\u6279\u3002"
    ] }) : null
  ] });
}
function renderPendingDetail(opts) {
  const { selectedPendingItem, inspectorScope, unavailable, busyKey, respond } = opts;
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { style: styles.sectionTitle, children: "\u5F85\u5BA1\u6279" }),
    selectedPendingItem ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(
      ApprovalCard,
      {
        item: selectedPendingItem,
        disabled: unavailable,
        busy: busyKey === "respond:" + selectedPendingItem.requestId,
        onRespond: respond
      },
      selectedPendingItem.requestId
    ) : /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("p", { style: styles.note, children: [
      "\u6CA1\u6709",
      inspectorScope === "group" ? "\u5F53\u524D\u7EC4\u7684" : "",
      "\u5F85\u5BA1\u6279\u3002"
    ] })
  ] });
}

// plugins-src/@cmc/huddle/src/console.tsx
var import_jsx_runtime10 = require("react/jsx-runtime");
function HuddleRightPanelBody(props) {
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  const [mountedId, setMountedId] = React8.useState(() => currentMountedSessionId());
  const [directedTarget, setDirectedTarget] = React8.useState(() => getRightDirectedTarget());
  React8.useEffect(() => {
    const timer = setInterval(() => setMountedId(currentMountedSessionId()), 3e3);
    return () => clearInterval(timer);
  }, []);
  React8.useEffect(() => {
    const onOpenRight = () => {
      setDirectedTarget(getRightDirectedTarget());
    };
    window.addEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
    return () => window.removeEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
  }, []);
  const clearDirected = React8.useCallback(() => {
    setRightDirectedTarget(null);
    setDirectedTarget(null);
  }, []);
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "cmc-huddle-right", style: styles.rightShell, children: [
    /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("style", { children: RIGHT_PANEL_CSS }),
    /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
      HuddleConsole,
      {
        active: tabActive,
        directedTarget,
        mountedSessionId: mountedId,
        onClearDirected: clearDirected
      }
    )
  ] });
}
function HuddleRightTabTitle() {
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { children: HUDDLE_TAB_TITLE });
}
function HuddleConsole(props) {
  const active = props?.active !== false;
  const open = active;
  const setOpen = (_next) => {
  };
  const [snapshot, setSnapshot] = React8.useState(null);
  const [stateError, setStateError] = React8.useState("");
  const [selectedGroupId, setSelectedGroupId] = React8.useState("");
  const [focusedAgentId, setFocusedAgentId] = React8.useState("");
  const [commGroups, setCommGroups] = React8.useState(false);
  const [commSession, setCommSession] = React8.useState("");
  const [commPeer, setCommPeer] = React8.useState(void 0);
  const [panelIds, setPanelIds] = React8.useState([]);
  const [view, setView] = React8.useState("agents");
  const [agentActionBusy, setAgentActionBusy] = React8.useState("");
  const [inspectorScope, setInspectorScope] = React8.useState("global");
  const [events, setEvents] = React8.useState([]);
  const [eventsCursor, setEventsCursor] = React8.useState(null);
  const [eventsError, setEventsError] = React8.useState("");
  const [eventsBusy, setEventsBusy] = React8.useState(false);
  const [composerText, setComposerText] = React8.useState("");
  const [composerTarget, setComposerTarget] = React8.useState("");
  const [cards, setCards] = React8.useState([]);
  const [composerCards, setComposerCards] = React8.useState(() => composerCardStore.slice());
  const [actionError, setActionError] = React8.useState("");
  const [actionNotice, setActionNotice] = React8.useState("");
  const [busyKey, setBusyKey] = React8.useState("");
  const [detailOpen, setDetailOpen] = React8.useState(false);
  const [moreOpen, setMoreOpen] = React8.useState(false);
  const [statusFilter, setStatusFilter] = React8.useState("all");
  const [agentsDisplay, setAgentsDisplay] = React8.useState(() => loadAgentsDisplayMode());
  const [agentQuery, setAgentQuery] = React8.useState("");
  const [boardEndedOpen, setBoardEndedOpen] = React8.useState(false);
  const changeAgentsDisplay = (mode) => {
    setAgentsDisplay(mode);
    saveAgentsDisplayMode(mode);
  };
  const [selectedPendingId, setSelectedPendingId] = React8.useState("");
  const [usageState, setUsageState] = React8.useState(null);
  const manualSelectRef = React8.useRef(false);
  const [createOpen, setCreateOpen] = React8.useState(false);
  const [createTitle, setCreateTitle] = React8.useState("\u65B0\u7684 Huddle");
  const [createMembers, setCreateMembers] = React8.useState([]);
  const [confirmDissolve, setConfirmDissolve] = React8.useState(false);
  const [roleDraft, setRoleDraft] = React8.useState("");
  const [streamLive, setStreamLive] = React8.useState(false);
  const [changes, setChanges] = React8.useState([]);
  const [changesError, setChangesError] = React8.useState("");
  const [changesBusy, setChangesBusy] = React8.useState(false);
  const [diffBusyPath, setDiffBusyPath] = React8.useState("");
  const [expandedPaths, setExpandedPaths] = React8.useState({});
  const commandRef = React8.useRef(null);
  const stateTicketRef = React8.useRef(0);
  const eventsTicketRef = React8.useRef(0);
  const [pendingTarget, setPendingTarget] = React8.useState(null);
  const [missingTarget, setMissingTarget] = React8.useState(null);
  const pendingTargetRef = React8.useRef(null);
  const pendingSinceRef = React8.useRef(0);
  const snapshotRef = React8.useRef(null);
  const openRef = React8.useRef(false);
  const arrivedTargetRef = React8.useRef(null);
  const arrivedRevisionRef = React8.useRef(0);
  const selectedGroupRef = React8.useRef("");
  const remoteState = useRemoteMcpState(open, view, () => setOpen(false));
  React8.useEffect(() => {
    const onCard = () => setComposerCards(composerCardStore.slice());
    window.addEventListener("cmc-huddle:card", onCard);
    return () => window.removeEventListener("cmc-huddle:card", onCard);
  }, []);
  const applySnapshot = React8.useCallback((next) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setStateError("");
    const pending = pendingTargetRef.current;
    let pendingGroupId = "";
    let effectiveSelectedGroupId = selectedGroupRef.current;
    if (pending) {
      pendingGroupId = pending.groupId;
      const resolution = resolvePendingGroup(next, pending, Date.now() - pendingSinceRef.current);
      if (resolution === "found") {
        pendingTargetRef.current = null;
        setPendingTarget(null);
        setMissingTarget(null);
        arrivedTargetRef.current = pending;
        arrivedRevisionRef.current = next.revision;
        setSelectedGroupId(pending.groupId);
        selectedGroupRef.current = pending.groupId;
        effectiveSelectedGroupId = pending.groupId;
      } else if (resolution === "missing") {
        pendingTargetRef.current = null;
        setPendingTarget(null);
        setMissingTarget(pending);
        setSelectedGroupId("");
        selectedGroupRef.current = "";
        effectiveSelectedGroupId = "";
      } else {
        setSelectedGroupId("");
        selectedGroupRef.current = "";
        effectiveSelectedGroupId = "";
      }
    } else {
      const arrived = arrivedTargetRef.current;
      const arrivedGone = Boolean(arrived) && !next.groups.some((g) => g.groupId === arrived.groupId) && !(next.revision > 0 && arrivedRevisionRef.current > 0 && next.revision < arrivedRevisionRef.current);
      if (arrived && arrivedGone) {
        arrivedTargetRef.current = null;
        pendingGroupId = arrived.groupId;
        setMissingTarget(arrived);
        setSelectedGroupId("");
        selectedGroupRef.current = "";
        effectiveSelectedGroupId = "";
      } else {
        setSelectedGroupId((prev) => prev && next.groups.some((g) => g.groupId === prev) ? prev : prev ? "" : prev);
      }
    }
    setFocusedAgentId((prev) => resolveFocusedAgentId(next, effectiveSelectedGroupId, prev, pendingGroupId));
    setPanelIds((prev) => prev.filter((id) => next.agents.some((a) => a.agentId === id)).slice(0, MAX_PANELS));
  }, []);
  const loadState = React8.useCallback(async (keep) => {
    const ticket = ++stateTicketRef.current;
    try {
      const payload = await withTimeout(huddleApi("GET", "state"), REQUEST_TIMEOUT_MS);
      if (ticket !== stateTicketRef.current) return;
      applySnapshot(normalizeSnapshot(payload));
    } catch (e) {
      if (ticket !== stateTicketRef.current) return;
      setStateError(errorText(e));
      if (!keep) {
        setSnapshot(null);
        snapshotRef.current = null;
      }
    }
  }, [applySnapshot]);
  const cancelDirectedTarget = () => {
    pendingTargetRef.current = null;
    setPendingTarget(null);
    setMissingTarget(null);
    arrivedTargetRef.current = null;
  };
  const selectGroupManually = (groupId) => {
    cancelDirectedTarget();
    manualSelectRef.current = true;
    setSelectedGroupId(groupId);
    selectedGroupRef.current = groupId;
  };
  const returnToRunDetail = (target) => {
    cancelDirectedTarget();
    setOpen(false);
    const detail = { kind: "workflows" };
    if (target.runId) detail.runId = target.runId;
    if (target.workflowId) detail.workflowId = target.workflowId;
    hostBus().emit("cmc:open-panel", detail);
  };
  const loadEvents = React8.useCallback(async (groupId, cursor, append) => {
    const ticket = ++eventsTicketRef.current;
    setEventsBusy(true);
    try {
      const path = "groups/" + encodeURIComponent(groupId) + "/events?limit=" + EVENTS_PAGE + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      const payload = await withTimeout(huddleApi("GET", path), REQUEST_TIMEOUT_MS);
      if (ticket !== eventsTicketRef.current) return;
      const page = normalizeEventsPage(payload);
      setEvents((prev) => append ? mergeEvents(prev, page.events) : cursor ? mergeEvents(prev, page.events) : page.events);
      setEventsCursor(page.nextCursor);
      setEventsError("");
    } catch (e) {
      if (ticket !== eventsTicketRef.current) return;
      setEventsError(errorText(e));
    } finally {
      if (ticket === eventsTicketRef.current) setEventsBusy(false);
    }
  }, []);
  React8.useEffect(() => {
    void loadState(false);
  }, [loadState]);
  React8.useEffect(() => {
    const target = props?.directedTarget || null;
    if (!target) return;
    if (pendingTargetRef.current?.groupId === target.groupId) return;
    pendingTargetRef.current = target;
    pendingSinceRef.current = Date.now();
    setPendingTarget(target);
    setMissingTarget(null);
  }, [props?.directedTarget?.groupId]);
  React8.useEffect(() => {
    if (!active || !snapshot || manualSelectRef.current) return;
    if (pendingTargetRef.current || selectedGroupId) return;
    const scope = resolveRightScope(snapshot, props?.mountedSessionId || currentMountedSessionId(), "");
    if (scope.group) {
      selectedGroupRef.current = scope.group.groupId;
      setSelectedGroupId(scope.group.groupId);
    }
    if (scope.currentAgent && !focusedAgentId) setFocusedAgentId(scope.currentAgent.agentId);
  }, [active, snapshot, props?.mountedSessionId, selectedGroupId, focusedAgentId]);
  React8.useEffect(() => {
    if (!open) return;
    void loadState(true);
  }, [open, loadState]);
  React8.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let unsubscribe;
    let retryTimer;
    let attempt = 0;
    const disconnect = () => {
      unsubscribe?.();
      unsubscribe = void 0;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = void 0;
      }
    };
    const connect = () => {
      if (cancelled || document.hidden) return;
      unsubscribe = subscribeHuddleStream({
        onSnapshot: (payload) => {
          if (cancelled) return;
          attempt = 0;
          setStreamLive(true);
          applySnapshot(normalizeSnapshot(payload));
        },
        onStatus: (live) => {
          if (cancelled) return;
          if (live) {
            attempt = 0;
            setStreamLive(true);
            return;
          }
          setStreamLive(false);
          const delay = STREAM_BACKOFF_MS[Math.min(attempt, STREAM_BACKOFF_MS.length - 1)];
          attempt += 1;
          retryTimer = setTimeout(() => {
            if (!document.hidden) connect();
          }, delay);
        }
      });
    };
    const onVisibility = () => {
      if (document.hidden) {
        disconnect();
        setStreamLive(false);
      } else {
        attempt = 0;
        connect();
      }
    };
    connect();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      disconnect();
      setStreamLive(false);
    };
  }, [open, applySnapshot]);
  React8.useEffect(() => {
    if (!pendingTarget) return;
    const timer = setTimeout(() => {
      if (pendingTargetRef.current?.groupId !== pendingTarget.groupId) return;
      pendingTargetRef.current = null;
      setPendingTarget(null);
      setMissingTarget(pendingTarget);
      setFocusedAgentId("");
    }, PENDING_GROUP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pendingTarget]);
  React8.useEffect(() => {
    openRef.current = open;
    selectedGroupRef.current = selectedGroupId;
    if (!open) cancelDirectedTarget();
  }, [open, selectedGroupId]);
  React8.useEffect(() => {
    if (!open || streamLive) return;
    const timer = setInterval(() => {
      if (!document.hidden) void loadState(true);
    }, STREAM_FALLBACK_POLL_MS);
    return () => clearInterval(timer);
  }, [open, streamLive, loadState]);
  const selectedGroup = snapshot?.groups.find((g) => g.groupId === selectedGroupId) || null;
  const contactGroups = (snapshot?.groups || []).filter((group) => group.members.length || group.kind === "huddle");
  const hasContactGroup = !!selectedGroup && contactGroups.includes(selectedGroup);
  const focusedAgent = snapshot?.agents.find((a) => a.agentId === focusedAgentId) || null;
  React8.useEffect(() => {
    setConfirmDissolve(false);
    setActionError("");
    if (selectedGroup) {
      setFocusedAgentId((prev) => prev && selectedGroup.members.some((m) => m.agentId === prev) ? prev : selectedGroup.members[0]?.agentId || "");
      setPanelIds(selectedGroup.memberAgentIds.slice(0, MAX_PANELS));
      setComposerTarget(selectedGroup.memberAgentIds[0] || "");
    }
  }, [selectedGroupId]);
  React8.useEffect(() => {
    if (!open || view !== "comm" || !commGroups || !hasContactGroup) return;
    void loadEvents(selectedGroupId, null, false);
    const timer = setInterval(() => {
      if (!document.hidden) void loadEvents(selectedGroupId, null, false);
    }, EVENTS_POLL_MS);
    return () => {
      eventsTicketRef.current += 1;
      clearInterval(timer);
    };
  }, [open, view, commGroups, hasContactGroup, selectedGroupId, loadEvents]);
  React8.useEffect(() => {
    setRoleDraft(focusedAgent?.role || "");
  }, [focusedAgentId]);
  const unavailable = !snapshot;
  const panels = panelAgents(snapshot, panelIds);
  const pendingVisible = snapshot ? filterPending(snapshot.pendingInteractions, inspectorScope, selectedGroupId) : [];
  const composerCardList = Array.isArray(composerCards) && composerCards.length ? composerCards : composerCardStore.slice();
  const openPluginPanel = (kind) => {
    setOpen(false);
    hostBus().emit("cmc:open-panel", { kind });
  };
  const desktopConsole = Boolean(window.dshChat?.api);
  const openSession = (sessionId) => {
    setOpen(false);
    hostBus().emit("cmc:open-session", { sessionId });
  };
  const togglePanel = (agentId) => {
    setPanelIds((prev) => {
      if (prev.includes(agentId)) return prev.filter((id) => id !== agentId);
      if (prev.length >= MAX_PANELS) return prev;
      return [...prev, agentId];
    });
  };
  const toggleCreateMember = (agentId) => {
    setCreateMembers((prev) => prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]);
  };
  const runAction = async (key, fn) => {
    setBusyKey(key);
    setActionError("");
    setActionNotice("");
    try {
      await fn();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusyKey("");
    }
  };
  const respond = (item, body) => {
    void runAction("respond:" + item.requestId, async () => {
      await withTimeout(huddleApi("POST", "interactions/" + encodeURIComponent(item.requestId) + "/respond", body), REQUEST_TIMEOUT_MS);
      await loadState(true);
    });
  };
  const runAgentAction = (agent, action, text) => {
    if (agentActionBusy) return;
    setAgentActionBusy(agent.agentId + ":" + action);
    setActionError("");
    setActionNotice("");
    void (async () => {
      const outcome = await performAgentAction(agent.agentId, action, text);
      setAgentActionBusy("");
      if (outcome.ok) {
        setActionNotice(`${outcome.message}\uFF1A${agentLabel(agent)}`);
        await loadState(true);
      } else if (outcome.unsupported) {
        setActionError(`${outcome.message}\uFF08${agentLabel(agent)}\uFF09`);
      } else {
        setActionError(`\u4ECB\u5165\u5931\u8D25\uFF1A${outcome.message}\uFF08${agentLabel(agent)}\uFF09`);
      }
    })();
  };
  const createRoom = () => {
    const title = createTitle.trim();
    if (!title) {
      setActionError("\u623F\u95F4\u6807\u9898\u4E0D\u80FD\u4E3A\u7A7A");
      return;
    }
    void runAction("create", async () => {
      const payload = await withTimeout(
        huddleApi("POST", "groups", { title, memberAgentIds: createMembers }),
        REQUEST_TIMEOUT_MS
      );
      const p = payload && typeof payload === "object" ? payload : {};
      const group = p.group && typeof p.group === "object" ? p.group : {};
      const newId = str(group.groupId) || str(p.groupId) || str(p.id);
      setCreateOpen(false);
      await loadState(true);
      if (newId) setSelectedGroupId(newId);
    });
  };
  const dissolveGroup = () => {
    if (!selectedGroup) return;
    void runAction("dissolve", async () => {
      await withTimeout(huddleApi("DELETE", "groups/" + encodeURIComponent(selectedGroup.groupId)), REQUEST_TIMEOUT_MS);
      setSelectedGroupId("");
      setConfirmDissolve(false);
      await loadState(true);
    });
  };
  const patchMembers = (add, remove) => {
    if (!selectedGroup) return;
    const body = {};
    if (add.length) body.add = add;
    if (remove.length) body.remove = remove;
    void runAction("members", async () => {
      await withTimeout(huddleApi("PATCH", "groups/" + encodeURIComponent(selectedGroup.groupId) + "/members", body), REQUEST_TIMEOUT_MS);
      await loadState(true);
    });
  };
  const saveRole = () => {
    if (!focusedAgent) return;
    const role = roleDraft.trim();
    if (!role) {
      setActionError("\u89D2\u8272\u58F0\u660E\u4E0D\u80FD\u4E3A\u7A7A");
      return;
    }
    void runAction("role", async () => {
      await withTimeout(huddleApi("POST", "agents/" + encodeURIComponent(focusedAgent.agentId) + "/role", { role }), REQUEST_TIMEOUT_MS);
      setActionNotice("\u89D2\u8272\u5DF2\u66F4\u65B0");
      await loadState(true);
    });
  };
  const loadChanges = () => {
    const sessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : "";
    if (!sessionId) {
      setChangesError("\u5F53\u524D Agent \u6CA1\u6709\u771F\u5B9E\u4F1A\u8BDD\uFF0C\u65E0\u6CD5\u8BFB\u53D6\u6539\u52A8\u3002");
      return;
    }
    void runAction("changes", async () => {
      setChangesBusy(true);
      setChangesError("");
      try {
        const payload = await withTimeout(
          huddleApi(
            "GET",
            `/api/threads/${encodeURIComponent(sessionId)}/events?turns=3&activityDetails=per-event`
          ),
          REQUEST_TIMEOUT_MS
        );
        setChanges(normalizeChanges(payload?.events));
        setExpandedPaths({});
      } catch (e) {
        setChangesError(errorText(e));
      } finally {
        setChangesBusy(false);
      }
    });
  };
  const loadChangeDiff = (change) => {
    const sessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : "";
    if (!sessionId || diffBusyPath) return;
    if (expandedPaths[change.path]) {
      setExpandedPaths((prev) => ({ ...prev, [change.path]: false }));
      return;
    }
    setExpandedPaths((prev) => ({ ...prev, [change.path]: true }));
    if (change.diff) return;
    void (async () => {
      setDiffBusyPath(change.path);
      setChangesError("");
      try {
        const payload = await withTimeout(
          huddleApi("GET", change.groupId ? `/api/threads/${encodeURIComponent(sessionId)}/activity?groupId=${encodeURIComponent(change.groupId)}` : `/api/threads/${encodeURIComponent(sessionId)}/activity?eventIds=${encodeURIComponent(JSON.stringify([change.eventId]))}`),
          REQUEST_TIMEOUT_MS
        );
        const found = normalizeChanges(payload?.events).find((c) => c.path === change.path && c.diff);
        if (found) {
          setChanges((prev) => prev.map((c) => c.path === change.path ? { ...c, diff: found.diff } : c));
        } else {
          setChangesError("\u8BE5\u6587\u4EF6\u7684 diff \u6682\u4E0D\u53EF\u7528\uFF08\u4E8B\u4EF6\u8BB0\u5F55\u5DF2\u66F4\u65B0\uFF0C\u8BF7\u91CD\u65B0\u52A0\u8F7D\u6539\u52A8\uFF09\u3002");
        }
      } catch (e) {
        setChangesError(errorText(e));
      } finally {
        setDiffBusyPath("");
      }
    })();
  };
  const gitMountedSessionId = str(props?.mountedSessionId) || currentMountedSessionId();
  const gitFocusedSessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : "";
  const commSessions = /* @__PURE__ */ new Map();
  for (const agent of snapshot?.agents || []) {
    if (isRealSession(agent) && !commSessions.has(agent.sessionId)) commSessions.set(agent.sessionId, agent);
  }
  const commId = commSession || gitMountedSessionId || gitFocusedSessionId || commSessions.keys().next().value || "";
  const commLabel = (agent) => agentDisplayName(agent) || (agent?.harness ? agent.harness + " \u4F1A\u8BDD" : "\u5F53\u524D\u4F1A\u8BDD");
  const commName = commLabel(snapshot?.agents.find((a) => a.sessionId === commId));
  const pickSession = (id, peer) => {
    setCommSession(id);
    setCommPeer(peer);
    setCommGroups(false);
    setDetailOpen(Boolean(peer));
  };
  React8.useEffect(() => {
    setCommSession("");
    setCommPeer(void 0);
    setCommGroups(false);
  }, [gitMountedSessionId]);
  const gitState = useWorkspaceChangesState({
    view,
    snapshot,
    focusedAgent,
    gitMountedSessionId,
    gitFocusedSessionId
  });
  const addCard = (card) => {
    const id = newRequestId("cmc-huddle-card");
    setCards((prev) => [{ ...card, id }, ...prev].slice(0, 20));
    return id;
  };
  const updateCard = (id, patch) => {
    setCards((prev) => prev.map((c) => c.id === id ? { ...c, ...patch } : c));
  };
  const sendParsed = async (parsed, requestId) => {
    if (parsed.kind === "delegate") {
      const parentAgent = focusedAgent && isRealSession(focusedAgent) ? focusedAgent : snapshot?.agents.find((a) => isRealSession(a)) || null;
      if (!parentAgent) throw new Error("delegate \u9700\u8981\u4E00\u4E2A\u5DF2\u6709\u4F1A\u8BDD\u4F5C\u4E3A\u7236\u4F1A\u8BDD\uFF1A\u5148\u6253\u5F00\u4E00\u4E2A\u5DF2\u6709\u4F1A\u8BDD\u518D\u8BD5");
      return withTimeout(huddleApi("POST", "/api/cross-harness/tasks", {
        parentId: parentAgent.sessionId,
        model: parsed.model,
        text: parsed.text,
        clientRequestId: requestId
      }), REQUEST_TIMEOUT_MS);
    }
    if (parsed.kind === "message" && composerTarget === BROADCAST_TARGET) {
      if (!selectedGroup) throw new Error("\u7FA4\u64AD\u9700\u8981\u5148\u9009\u62E9\u4E00\u4E2A\u534F\u4F5C\u7EC4");
      const mentions = extractBroadcastMentions(parsed.text, selectedGroup.memberAgentIds);
      return withTimeout(huddleApi("POST", "groups/" + encodeURIComponent(selectedGroup.groupId) + "/message", {
        text: parsed.text,
        mentions,
        requestId
      }), REQUEST_TIMEOUT_MS);
    }
    const toAgentId = parsed.kind === "huddle" ? parsed.toAgentId : composerTarget;
    if (!toAgentId) throw new Error("\u8BF7\u9009\u62E9\u6D88\u606F\u76EE\u6807");
    if (selectedGroup && selectedGroup.memberAgentIds.includes(toAgentId)) {
      return withTimeout(huddleApi("POST", "groups/" + encodeURIComponent(selectedGroup.groupId) + "/message", {
        toAgentId,
        text: parsed.text,
        requestId
      }), REQUEST_TIMEOUT_MS);
    }
    if (parsed.kind === "huddle") {
      if (!snapshot) throw new Error("\u534F\u4F5C\u53F0\u72B6\u6001\u5C1A\u672A\u52A0\u8F7D\uFF0C\u6682\u65F6\u65E0\u6CD5\u76F4\u804A");
      const target = resolveDirectTarget(snapshot, parsed.toAgentId);
      return withTimeout(huddleApi("POST", "/api/console-management/huddle/direct-message", {
        toAgentId: target.agentId,
        text: parsed.text,
        requestId
      }), REQUEST_TIMEOUT_MS);
    }
    if (!selectedGroup) throw new Error("/huddle \u9700\u8981\u5148\u9009\u62E9\u4E00\u4E2A\u534F\u4F5C\u7EC4");
    throw new Error("\u76EE\u6807\u4E0D\u5728\u5F53\u524D\u534F\u4F5C\u7EC4\u5185");
  };
  const retryCard = (card) => {
    if (!card.retryBody) return;
    updateCard(card.id, { status: "pending", body: "\u91CD\u8BD5\u4E2D\u2026" });
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi(card.retryMethod, card.retryPath, card.retryBody), REQUEST_TIMEOUT_MS);
        updateCard(card.id, { status: "ok", body: receiptText(payload) });
        await loadState(true);
        if (selectedGroupId) void loadEvents(selectedGroupId, null, false);
      } catch (e) {
        updateCard(card.id, { status: "error", body: errorText(e) });
      }
    })();
  };
  const submitComposer = () => {
    const parsed = parseCommand(composerText);
    if (!parsed) return;
    if (parsed.kind === "invalid") {
      addCard({ kind: "\u547D\u4EE4", title: composerText.trim().slice(0, 60), body: parsed.reason, status: "error", requestId: "", retryBody: null, retryPath: "", retryMethod: "" });
      return;
    }
    const requestId = newRequestId("cmc-huddle-msg");
    const isDelegate = parsed.kind === "delegate";
    const directHuddle = parsed.kind === "huddle" && !(selectedGroup && selectedGroup.memberAgentIds.includes(parsed.toAgentId));
    const retryPath = isDelegate ? "/api/cross-harness/tasks" : directHuddle ? "/api/console-management/huddle/direct-message" : selectedGroup ? "groups/" + encodeURIComponent(selectedGroup.groupId) + "/message" : "";
    const isBroadcast = parsed.kind === "message" && composerTarget === BROADCAST_TARGET;
    const parentForRetry = !isDelegate && (directHuddle || selectedGroup) ? isBroadcast && selectedGroup ? { text: parsed.text, mentions: extractBroadcastMentions(parsed.text, selectedGroup.memberAgentIds), requestId } : { toAgentId: parsed.kind === "huddle" ? parsed.toAgentId : composerTarget, text: parsed.text, requestId } : null;
    const cardId = addCard({
      kind: isDelegate ? "delegate" : "huddle",
      title: composerText.trim().slice(0, 80),
      body: "\u53D1\u9001\u4E2D\u2026",
      status: "pending",
      requestId,
      retryBody: parentForRetry,
      retryPath,
      retryMethod: "POST"
    });
    void (async () => {
      try {
        const payload = await sendParsed(parsed, requestId);
        updateCard(cardId, { status: "ok", body: receiptText(payload), retryBody: null });
        setComposerText("");
        await loadState(true);
        if (!isDelegate && selectedGroupId) void loadEvents(selectedGroupId, null, false);
      } catch (e) {
        updateCard(cardId, { status: "error", body: errorText(e) });
      }
    })();
  };
  const agentNameById = (id) => {
    const found = snapshot?.agents.find((a) => a.agentId === id);
    return found ? agentLabel(found) : id;
  };
  const workflowGroupsNow = sortGroupsForDisplay((snapshot?.groups || []).filter((g) => g.kind === "workflow" || g.kind === "batch"));
  const selectedWorkflowGroup = workflowGroupsNow.find((g) => g.groupId === selectedGroupId) || workflowGroupsNow[0] || null;
  const writeLeasesNow = snapshot ? collectWriteLeases(snapshot) : [];
  const leaseConflictsNow = snapshot ? collectLeaseConflicts(snapshot) : [];
  const queuedNow = snapshot ? collectQueuedAgents(snapshot) : [];
  const durationsNow = (snapshot?.agents || []).filter((a) => a.durationMs !== void 0);
  const selectedPendingItem = pendingVisible.find((p) => p.requestId === selectedPendingId) || pendingVisible[0] || null;
  const taskViews = [["workflow", "\u5DE5\u4F5C\u6D41"], ["remote", "\u8FDC\u7A0B\u4EFB\u52A1"], ["split", "\u76D1\u770B"], ["resources", "\u8D44\u6E90"]];
  const section = taskViews.some(([id]) => id === view) ? "workflow" : view;
  const onViewTabKeyDown = (event) => {
    const ids = ["agents", "changes", "comm", "workflow", "pending"];
    const target = event.target;
    const index = ids.findIndex((v) => target.id === "cmc-huddle-view-tab-" + v);
    if (index < 0) return;
    let nextIndex;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % ids.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + ids.length) % ids.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = ids.length - 1;
    else return;
    event.preventDefault();
    const next = ids[nextIndex];
    setView(next);
    setDetailOpen(false);
    document.getElementById("cmc-huddle-view-tab-" + next)?.focus();
  };
  React8.useEffect(() => {
    setUsageState(null);
    if (!active) return;
    const sid = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : "";
    if (!sid) return;
    let cancelled = false;
    void fetchSessionUsage(sid).then((next) => {
      if (!cancelled) setUsageState(next);
    }).catch(() => {
      if (!cancelled) setUsageState(null);
    });
    return () => {
      cancelled = true;
    };
  }, [active, focusedAgentId]);
  const sortedGroupsNow = sortGroupsForDisplay(snapshot?.groups || []);
  const groupVisibleUnderFilter = (group) => Boolean(group.members.length) && (filterAgentsForAgentsView(group.members.filter((m) => !m.terminalState), statusFilter, agentQuery).length > 0 || filterAgentsForAgentsView(group.members.filter((m) => Boolean(m.terminalState)), statusFilter, agentQuery).length > 0);
  const activeGroupsNow = sortedGroupsNow.filter((g) => !isEndedGroup(g));
  const endedGroupsNow = sortedGroupsNow.filter((g) => isEndedGroup(g) && groupVisibleUnderFilter(g));
  const historyOpen = statusFilter === "ended" || endedGroupsNow.some((g) => g.groupId === selectedGroupId);
  const scopedAgentsForAgentsView = filterAgentsForAgentsView(snapshot?.agents || [], statusFilter, agentQuery);
  const boardPartitions = partitionAgentsForBoard(scopedAgentsForAgentsView);
  const activityFeed = buildAgentsActivityFeed(scopedAgentsForAgentsView);
  const soloVisibleForAgentsView = filterAgentsForAgentsView(snapshot?.soloAgents || [], statusFilter, agentQuery);
  const boardEndedOpenEffective = boardEndedOpen || statusFilter === "ended" || Boolean(focusedAgent?.terminalState);
  const running = snapshot?.counts.running || 0;
  const pendingCount = snapshot?.counts.pendingInteractions || 0;
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "cmc-huddle-console", "data-cmc-huddle-detail-open": detailOpen ? "true" : "false", "data-cmc-huddle-agents-display": view === "agents" ? agentsDisplay : "list", style: styles.shell, children: [
    /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("header", { style: styles.topBar, children: [
      /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: styles.headTitle, children: "\u534F\u4F5C\u53F0" }),
      snapshot && running > 0 ? /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("span", { className: "cmc-huddle-running-count", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: [
        running,
        " \u4E2A\u5728\u8DD1"
      ] }) : null,
      pendingCount > 0 ? /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("button", { type: "button", className: "cmc-huddle-topbar-pending", style: styles.smallButton, "aria-label": `${pendingCount} \u9879\u5F85\u5BA1\u6279`, onClick: () => {
        setView("pending");
        setDetailOpen(false);
      }, children: [
        pendingCount,
        " \u5F85\u5BA1\u6279"
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
      /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(
        "details",
        {
          style: { position: "relative", flex: "none" },
          open: moreOpen,
          onToggle: (e) => setMoreOpen(e.currentTarget.open),
          onKeyDown: (e) => {
            if (e.key === "Escape") setMoreOpen(false);
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("summary", { style: { ...styles.iconButton, cursor: "pointer", listStyle: "none" }, "aria-label": "\u66F4\u591A\u5DE5\u5177", title: "\u66F4\u591A\u5DE5\u5177", children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(HuddleMoreIcon, {}) }),
            /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { style: styles.menu, className: "cmc-huddle-topbar-more-menu", children: [
              /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", style: styles.smallButton, title: "\u6253\u5F00\u6A21\u578B\u8D26\u6237", onClick: () => {
                setMoreOpen(false);
                openPluginPanel("models");
              }, children: "\u8D26\u53F7/\u6A21\u578B" }),
              /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", style: styles.smallButton, title: "\u6253\u5F00\u7528\u91CF\u7EDF\u8BA1\u7684\u989D\u5EA6\u9875", onClick: () => {
                setMoreOpen(false);
                openPluginPanel("quota");
              }, children: "\u989D\u5EA6" }),
              /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", style: styles.smallButton, title: "\u6253\u5F00\u7BA1\u7406\u603B\u89C8", onClick: () => {
                setMoreOpen(false);
                openPluginPanel("manage");
              }, children: "\u603B\u89C8" })
            ] })
          ]
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
        "button",
        {
          type: "button",
          style: styles.iconButton,
          "aria-label": "\u5237\u65B0\u534F\u4F5C\u53F0",
          title: "\u5237\u65B0\u534F\u4F5C\u53F0",
          onClick: () => {
            void loadState(false);
            if (view === "remote") void remoteState.loadRemoteTasks(null, false);
            if (view === "changes") void gitState.loadGitChanges(null, false);
          },
          children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(HuddleRefreshIcon, {})
        }
      )
    ] }),
    stateError ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("p", { style: { ...styles.error, padding: "4px 16px 0", margin: 0 }, role: "alert", children: stateError }) : null,
    actionError ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("p", { style: { ...styles.error, padding: "4px 16px 0", margin: 0 }, role: "alert", children: actionError }) : null,
    actionNotice ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("p", { style: { ...styles.note, padding: "4px 16px 0", margin: 0 }, role: "status", children: actionNotice }) : null,
    renderComposerCards(composerCardList, (id) => {
      dismissComposerCard(id);
      setComposerCards(composerCardStore.slice());
    }),
    pendingTarget || missingTarget ? /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "center", padding: "4px 16px 0", flexWrap: "wrap" }, children: [
      pendingTarget ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: styles.rowMeta, role: "status", children: "\u6B63\u5728\u5B9A\u4F4D\u672C\u6B21\u8FD0\u884C\u7684\u534F\u4F5C\u7EC4\u2026" }) : null,
      missingTarget ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: styles.rowMeta, role: "alert", children: missingTarget.runId ? "\u672C\u6B21\u8FD0\u884C\u7684\u534F\u4F5C\u7EC4\u5DF2\u7ED3\u675F\u6216\u6682\u4E0D\u5B58\u5728\u3002" : "\u76EE\u6807\u534F\u4F5C\u7EC4\u5DF2\u7ED3\u675F\u6216\u6682\u4E0D\u5B58\u5728\u3002" }) : null,
      pendingTarget?.runId || missingTarget?.runId ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => returnToRunDetail(missingTarget || pendingTarget), children: "\u8FD4\u56DE\u672C\u6B21\u8FD0\u884C\u8BE6\u60C5" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => {
        cancelDirectedTarget();
        setDetailOpen(false);
        props?.onClearDirected?.();
      }, children: "\u8FD4\u56DE\u672C\u4F1A\u8BDD" })
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tablist", "aria-label": "\u534F\u4F5C\u53F0\u89C6\u56FE", className: "cmc-huddle-tabs", onKeyDown: onViewTabKeyDown, children: [
      ["agents", "\u4EE3\u7406"],
      ["changes", "\u53D8\u66F4"],
      ["comm", "\u901A\u4FE1"],
      ["workflow", "\u4EFB\u52A1"],
      ["pending", "\u5F85\u5BA1\u6279"]
    ].map(([v, label]) => /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(
      "button",
      {
        type: "button",
        role: "tab",
        title: v === "changes" ? "\u5DE5\u4F5C\u533A\u53D8\u66F4" : label,
        id: "cmc-huddle-view-tab-" + v,
        "aria-selected": section === v ? "true" : "false",
        "aria-controls": "cmc-huddle-view-panel-" + (section === v ? view : v),
        tabIndex: section === v ? 0 : -1,
        onClick: () => {
          setView(v);
          setDetailOpen(false);
        },
        children: [
          label,
          v === "pending" && pendingCount > 0 ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: { marginLeft: "4px" }, children: pendingCount }) : null
        ]
      },
      v
    )) }),
    section === "workflow" && /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "group", "aria-label": "\u4EFB\u52A1\u7C7B\u578B", className: "cmc-huddle-agents-segments", style: { margin: "10px 16px 0" }, children: taskViews.map(([id, label]) => /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
      "button",
      {
        type: "button",
        className: "cmc-huddle-agents-segment",
        "aria-pressed": id === view,
        onClick: () => {
          setView(id);
          setDetailOpen(id === "resources");
        },
        children: label
      },
      id
    )) }),
    /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "cmc-huddle-md", children: [
      /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "cmc-huddle-md-list", style: styles.listPane, "aria-label": "\u5217\u8868", children: [
        view === "agents" ? renderAgentsListPane({
          snapshot,
          stateError,
          unavailable,
          busyKey,
          statusFilter,
          setStatusFilter,
          agentQuery,
          setAgentQuery,
          agentsDisplay,
          changeAgentsDisplay,
          createOpen,
          setCreateOpen,
          createTitle,
          setCreateTitle,
          createMembers,
          toggleCreateMember,
          createRoom,
          scopedAgentsForAgentsView,
          activeGroupsNow,
          endedGroupsNow,
          historyOpen,
          soloVisibleForAgentsView,
          boardPartitions,
          boardEndedOpenEffective,
          setBoardEndedOpen,
          activityFeed,
          selectedGroupId,
          focusedAgentId,
          onSelectAgent: (agent, group) => {
            setFocusedAgentId(agent.agentId);
            if (isRealSession(agent)) pickSession(agent.sessionId);
            selectGroupManually(group ? group.groupId : "");
            setDetailOpen(true);
          },
          onSelectGroupHeader: (groupId) => {
            selectGroupManually(groupId);
            setDetailOpen(false);
          }
        }) : null,
        view === "changes" ? renderWorkspaceChangesList(gitState, () => setDetailOpen(true)) : null,
        view === "comm" ? renderCommList({
          open,
          snapshot,
          commGroups,
          setCommGroups,
          setDetailOpen,
          commId,
          commName,
          commPeer,
          commSessions,
          commLabel,
          gitMountedSessionId,
          pickSession,
          contactGroups,
          selectedGroupId,
          selectGroupManually
        }) : null,
        view === "workflow" ? renderWorkflowList({
          snapshot,
          workflowGroupsNow,
          selectedWorkflowGroup,
          onSelectGroup: (groupId) => {
            selectGroupManually(groupId);
            setDetailOpen(true);
          }
        }) : null,
        view === "resources" ? renderResourcesList({
          snapshot,
          writeLeasesCount: writeLeasesNow.length,
          leaseConflictsCount: leaseConflictsNow.length,
          queuedCount: queuedNow.length
        }) : null,
        view === "split" ? renderSplitList({
          snapshot,
          panelsCount: panels.length,
          panelIds,
          onFocusAgent: (agentId) => {
            setFocusedAgentId(agentId);
            manualSelectRef.current = true;
            setDetailOpen(true);
          },
          togglePanel
        }) : null,
        view === "remote" ? renderRemoteMcpList(remoteState, () => setDetailOpen(true)) : null,
        view === "pending" ? renderPendingList({
          snapshot,
          inspectorScope,
          setInspectorScope,
          pendingVisible,
          selectedPendingItem,
          agentNameById,
          onSelectPending: (requestId) => {
            setSelectedPendingId(requestId);
            setDetailOpen(true);
          }
        }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "cmc-huddle-md-detail", style: styles.detailPane, children: [
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("button", { type: "button", className: "cmc-huddle-detail-back", style: { ...styles.smallButton, marginBottom: "8px" }, onClick: () => setDetailOpen(false), children: "\u8FD4\u56DE\u5217\u8868" }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-agents", "aria-labelledby": "cmc-huddle-view-tab-agents", hidden: view !== "agents", children: focusedAgent ? renderAgentDetail({
          agent: focusedAgent,
          open,
          view,
          detailOpen,
          snapshot,
          focusedAgent,
          focusedAgentId,
          selectedGroup,
          panelIds,
          usageState,
          unavailable,
          busyKey,
          agentActionBusy,
          desktopConsole,
          roleDraft,
          setRoleDraft,
          saveRole,
          patchMembers,
          confirmDissolve,
          setConfirmDissolve,
          dissolveGroup,
          changes,
          changesError,
          changesBusy,
          diffBusyPath,
          expandedPaths,
          loadChanges,
          loadChangeDiff,
          runAgentAction,
          openSession,
          togglePanel,
          commLabel,
          onSelectContactPeer: (sessionId, peer) => {
            pickSession(sessionId, peer);
            setView("comm");
          },
          onClosePanel: () => setOpen(false)
        }) : selectedGroup ? /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(import_jsx_runtime10.Fragment, { children: [
          renderGroupDetail({
            group: selectedGroup,
            unavailable,
            busyKey,
            confirmDissolve,
            setConfirmDissolve,
            dissolveGroup
          }),
          /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(HiveRoomPanel, { groupId: selectedGroup.groupId, members: selectedGroup.members, events, disabled: unavailable })
        ] }) : /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("p", { style: styles.note, children: "\u9009\u62E9\u6210\u5458\u67E5\u770B\u8BE6\u60C5\u3002" }) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-changes", "aria-labelledby": "cmc-huddle-view-tab-changes", hidden: view !== "changes", children: renderWorkspaceChangesDetail(gitState, () => setDetailOpen(false)) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-comm", "aria-labelledby": "cmc-huddle-view-tab-comm", hidden: view !== "comm", children: renderCommDetail({
          open,
          view,
          commGroups,
          commPeer,
          commId,
          commName,
          hasContactGroup,
          selectedGroup,
          events,
          eventsCursor,
          eventsError,
          eventsBusy,
          loadEvents,
          focusedAgentId,
          agentNameById,
          commandRef,
          composerTarget,
          setComposerTarget,
          composerText,
          setComposerText,
          unavailable,
          submitComposer,
          cards,
          retryCard
        }) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-workflow", "aria-labelledby": "cmc-huddle-view-tab-workflow", hidden: view !== "workflow", children: renderWorkflowDetail(selectedWorkflowGroup) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-resources", "aria-labelledby": "cmc-huddle-view-tab-workflow", hidden: view !== "resources", children: renderResourcesDetail({ writeLeasesNow, leaseConflictsNow, queuedNow, durationsNow }) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-split", "aria-labelledby": "cmc-huddle-view-tab-workflow", hidden: view !== "split", children: renderSplitDetail({ view, panels, openSession, togglePanel }) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-remote", "aria-labelledby": "cmc-huddle-view-tab-workflow", hidden: view !== "remote", children: renderRemoteMcpDetail(remoteState) }),
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("div", { role: "tabpanel", id: "cmc-huddle-view-panel-pending", "aria-labelledby": "cmc-huddle-view-tab-pending", hidden: view !== "pending", children: renderPendingDetail({ selectedPendingItem, inspectorScope, unavailable, busyKey, respond }) })
      ] })
    ] })
  ] });
}
function HuddlePanel() {
  const [running, setRunning] = React8.useState(0);
  const [pendingCount, setPendingCount] = React8.useState(0);
  React8.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi("GET", "state"), REQUEST_TIMEOUT_MS);
        if (cancelled) return;
        const snap = normalizeSnapshot(payload);
        setRunning(snap.counts.running);
        setPendingCount(snap.counts.pendingInteractions);
      } catch {
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  React8.useEffect(() => {
    const onKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openHuddleRightPanel();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(
    "button",
    {
      type: "button",
      style: styles.trigger,
      title: "\u534F\u4F5C\u53F0",
      "aria-label": "\u534F\u4F5C\u53F0",
      onClick: () => openHuddleRightPanel(),
      children: [
        running > 0 ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: styles.dot, "aria-hidden": "true" }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { children: "\u534F\u4F5C\u53F0" }),
        pendingCount > 0 ? /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { style: styles.badge, children: pendingCount }) : null
      ]
    }
  );
}

// plugins-src/@cmc/huddle/src/client.tsx
function apply(ctx) {
  try {
    ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
      name: "sidebar.footer.action",
      id: "cmc-huddle",
      // 页脚横排首位：order 靠后会被侧栏宽度裁掉（总览 20 / 额度 30 / 活动 40 …）。
      order: 10,
      inject: () => ({})
    }, HuddlePanel));
  } catch (error) {
    console.error("[cmc-huddle] \u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    if (typeof ctx.sidebarRightTabs?.register === "function") {
      const registerTabType = () => ctx.sidebarRightTabs.register(huddleTabDefinition());
      if (typeof ctx.effect === "function") ctx.effect(registerTabType, "huddle: right tab type");
      else registerTabType();
    }
  } catch (error) {
    console.error("[cmc-huddle] \u53F3\u4FA7\u9875\u7B7E\u7C7B\u578B\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: HUDDLE_TAB_ID
    }, HuddleRightPanelBody));
  } catch (error) {
    console.error("[cmc-huddle] \u53F3\u4FA7\u9762\u677F\u6B63\u6587\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
      name: "sidebar.right.pane.tab.title",
      key: HUDDLE_TAB_ID
    }, HuddleRightTabTitle));
  } catch (error) {
    console.error("[cmc-huddle] \u53F3\u4FA7\u9762\u677F\u6807\u9898\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    setRightPanelMountedGetter(
      typeof ctx.sidebarRight?.mounted?.getSnapshot === "function" ? () => ctx.sidebarRight.mounted.getSnapshot() : void 0
    );
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onOpenRight = () => {
        openHuddleRightTab(ctx);
      };
      const onOpenRelay = (event) => {
        const raw = event.detail;
        const target = normalizeHuddleOpenDetail(raw);
        if (target) setRightDirectedTarget(target);
        openHuddleRightPanel();
      };
      const relay = () => {
        window.addEventListener(HUDDLE_OPEN_EVENT, onOpenRelay);
        window.addEventListener(HUDDLE_OPEN_FULL_EVENT, onOpenRelay);
        window.addEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
        return () => {
          window.removeEventListener(HUDDLE_OPEN_EVENT, onOpenRelay);
          window.removeEventListener(HUDDLE_OPEN_FULL_EVENT, onOpenRelay);
          window.removeEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
        };
      };
      if (typeof ctx.effect === "function") ctx.effect(relay, "huddle: open relay");
      else relay();
    }
  } catch (error) {
    console.error("[cmc-huddle] \u53F3\u4FA7\u9762\u677F\u5165\u53E3\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
  try {
    const triggers = ctx.inputTriggers ?? (typeof ctx.get === "function" ? ctx.get("inputTriggers") : void 0);
    if (triggers && typeof triggers.registerSource === "function") {
      const source = huddleSlashSource();
      if (typeof ctx.effect === "function") ctx.effect(() => triggers.registerSource(source), "huddle: slash source");
      else triggers.registerSource(source);
    }
  } catch (error) {
    console.error("[cmc-huddle] composer \u547D\u4EE4\u6E90\u6CE8\u518C\u5931\u8D25\uFF1A", error);
  }
}
var inject = ["slots", "inputTriggers", "sidebarRight", "sidebarRightTabs"];
var __cmcHuddle = {
  huddleApi,
  normalizeSnapshot,
  normalizeAgent,
  normalizeGroup,
  normalizePending,
  normalizeEventsPage,
  mergeEvents,
  filterPending,
  panelAgents,
  parseCommand,
  isRealSession,
  agentLabel,
  statusLabel,
  errorText,
  HuddlePanel,
  HuddleConsole,
  ApprovalCard,
  wrapAnswers,
  receiptText,
  parseComposerCommand,
  executeSlashCommand,
  normalizeModelCatalog,
  buildHandoffBody,
  parseHandoffReceipt,
  handoffStateLabel,
  submitHandoffContinue,
  fetchHandoffReceipt,
  styles,
  RIGHT_PANEL_CSS,
  normalizeSourceThreads,
  sourceOptionFromAgent,
  filterHandoffTargets,
  parseHandoffPreview,
  fetchHandoffPreview,
  openHandoffChildSession,
  classifyHandoffSubmitError,
  canQueryHandoff,
  isStaleHandoffPreview,
  attemptHandoffSubmit,
  attemptHandoffQuery,
  subscribeHuddleStream,
  tailLines,
  tailEntries,
  tailEntryForEvent,
  normalizeChanges,
  huddleSlashSource,
  composerCardStore,
  pushComposerCard,
  dismissComposerCard,
  HUDDLE_OPEN_EVENT,
  openHuddlePanel,
  normalizeHuddleOpenDetail,
  resolvePendingGroup,
  workflowRunGroupId,
  PENDING_GROUP_WAIT_MS,
  normalizeActivity,
  normalizeInitiator,
  normalizeFiles,
  agentMetaLine,
  activityText,
  initiatorText,
  filesSummary,
  resolveFocusedAgentId,
  cleanTaskText,
  extractTaskTitle,
  agentTaskTitle,
  agentDoingText,
  agentTaskInfoText,
  agentCharterText,
  agentServerDoingText,
  agentDoingSourceLabel,
  normalizeRecentActivities,
  agentRecentActivities,
  currentActivityEntry,
  agentCurrentActionText,
  agentCurrentActionLine,
  meaningfulActivityText,
  isGenericActivityLabel,
  activityEntryText,
  agentStatusDotColor,
  progressActivityEntry,
  toolActivityEntry,
  agentListActionText,
  agentActivityTimeText,
  cleanAgentName,
  agentDisplayName,
  isBadAgentName,
  parentSessionIdOf,
  agentMatchesStatusFilter,
  filterAgentsByStatus,
  agentFilesLine,
  agentsDisplayModeFromStorage,
  loadAgentsDisplayMode,
  saveAgentsDisplayMode,
  AGENTS_DISPLAY_STORAGE_KEY,
  agentMatchesAgentsSearch,
  filterAgentsForAgentsView,
  agentsBoardBucket,
  partitionAgentsForBoard,
  buildAgentsActivityFeed,
  AGENTS_ACTIVITY_FEED_LIMIT,
  HuddleMoreIcon,
  normalizeStringList,
  normalizeWriteLeases,
  normalizeLeaseConflict,
  normalizeArtifacts,
  isTerminalAgent,
  activeMembers,
  terminalMembers,
  isEndedGroup,
  agentStatusText,
  queueText,
  formatDurationMs,
  agentChangedFiles,
  blockingText,
  dependencyText,
  stepsQuotaText,
  artifactSummaryText,
  sortGroupsForDisplay,
  collectWriteLeases,
  collectLeaseConflicts,
  collectQueuedAgents,
  availableAgentActions,
  buildAgentActionBody,
  performAgentAction,
  agentActionLabel,
  waitingReasonLabel,
  terminalStateLabel,
  kindLabel,
  eventKindLabel,
  AgentActionControls,
  setRightDirectedTarget,
  getRightDirectedTarget,
  PanelTail,
  DetailLiveProgress,
  liveStepsFromEvent,
  mergeLiveSteps,
  cleanLiveProgressText,
  liveFileTargets,
  timeTextSec,
  normalizeRemoteMcpTasks,
  displayModelName,
  currentHarnessId,
  waitForWindowEvent,
  waitForHarness,
  normalizeWorkspaceChange,
  normalizeWorkspaceChangesPage,
  buildWorkspaceChangesPath,
  buildWorkspaceChangeDiffPath,
  normalizeWorkspaceChangeDiff,
  shortCommit,
  workspaceChangeAgentText,
  workspaceChangeInitiatorText,
  WORKSPACE_CHANGES_PAGE,
  GitDiffView,
  gitDiffLineKind,
  GIT_DIFF_PLAIN_LINE_LIMIT,
  requestRemoteMcpOpenGrant,
  openRemoteMcpSession,
  HUDDLE_TAB_ID,
  HUDDLE_TAB_KIND,
  HUDDLE_TAB_TITLE,
  HUDDLE_OPEN_RIGHT_EVENT,
  huddleTabDefinition,
  openHuddleRightTab,
  openHuddleRightPanel,
  openHuddleFullPanel,
  HUDDLE_OPEN_FULL_EVENT,
  currentMountedSessionId,
  HuddleRightPanelBody,
  HuddleRightTabTitle,
  resolveRightScope,
  sortRightAgents,
  waitingText,
  agentTimeText,
  normalizeSessionUsage,
  fetchSessionUsage,
  formatTokenCount,
  usageLine,
  ConcurrencySettings,
  normalizeConcurrency,
  parseConcurrencyForm,
  fetchConcurrencyPolicy,
  saveConcurrencyPolicy,
  CONCURRENCY_DEFAULTS,
  readRightSeenCursor,
  writeRightSeenCursor,
  latestEventCursor,
  countUnreadRightEvents,
  MAX_PANELS,
  EVENTS_PAGE,
  REMOTE_MCP_PAGE
};

		return module.exports;
	}
});
