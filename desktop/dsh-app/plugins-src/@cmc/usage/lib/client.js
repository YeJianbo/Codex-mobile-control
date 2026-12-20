// @cmc/usage — built from plugins-src/@cmc/usage/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/usage",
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

// plugins-src/@cmc/usage/src/client.tsx
var client_exports = {};
__export(client_exports, {
  QUOTA_TAB_ID: () => QUOTA_TAB_ID,
  QUOTA_TAB_KIND: () => QUOTA_TAB_KIND,
  QuotaTabBody: () => QuotaTabBody,
  UsagePanel: () => UsagePanel,
  __cmcUsage: () => __cmcUsage,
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

// plugins-src/@cmc/usage/src/client.tsx
var React4 = __toESM(require("react"), 1);

// plugins-src/@cmc/usage/src/UsagePanel.tsx
var React = __toESM(require("react"), 1);
var import_jsx_runtime = require("react/jsx-runtime");
function formatShortTime(value) {
  if (!value) return "\u2014";
  const date = new Date(value);
  const ts = date.getTime();
  if (Number.isNaN(ts) || ts < Date.UTC(2020, 0, 1)) return "\u2014";
  const sameYear = date.getFullYear() === (/* @__PURE__ */ new Date()).getFullYear();
  return date.toLocaleString("zh-CN", sameYear ? { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false } : { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}
function formatRelativeTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const diffSec = Math.round((Date.now() - date.getTime()) / 1e3);
  if (diffSec < 60) return "\u521A\u521A";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} \u5206\u949F\u524D`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} \u5C0F\u65F6\u524D`;
  if (diffSec < 2592e3) return `${Math.floor(diffSec / 86400)} \u5929\u524D`;
  return formatShortTime(value);
}
function windowShortLabel(name) {
  const text = String(name || "");
  if (/^5\s*(h|小时)|5\s*小时额度/i.test(text)) return "5 \u5C0F\u65F6";
  if (/^7\s*(d|天)|weekly|每周额度|7\s*天/i.test(text)) return /3p|claude|gpt/i.test(text) ? "Claude/GPT \u5468" : "7 \u5929";
  if (/month|30\s*(d|天)/i.test(text)) return "\u672C\u6708";
  if (/day|24\s*h|今日/i.test(text)) return "\u4ECA\u65E5";
  return text || "\u989D\u5EA6";
}
function accountShortName(name) {
  const raw = String(name || "");
  const tail = raw.includes(" \xB7 ") ? raw.split(" \xB7 ").pop() || "" : raw;
  const short = tail.includes("@") ? tail.split("@")[0] : tail;
  return short.length > 16 ? `${short.slice(0, 15)}\u2026` : short;
}
function clampPercent(value) {
  return Math.max(0, Math.min(100, value));
}
function hasFinitePercent(quotaWindow) {
  return typeof quotaWindow.remainingPercent === "number" && Number.isFinite(quotaWindow.remainingPercent);
}
function sortedWindows(windows) {
  const finite = windows.filter(hasFinitePercent).sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent));
  const rest = windows.filter((w) => !hasFinitePercent(w));
  return [...finite, ...rest];
}
function quotaTone(percent) {
  if (percent == null || !Number.isFinite(Number(percent))) return "muted";
  const n = Number(percent);
  if (n <= 5) return "danger";
  if (n <= 25) return "warn";
  return "ok";
}
function quotaToneLabel(tone, percent) {
  if (tone === "muted") return "\u672A\u77E5";
  const n = Number(percent);
  if (Number.isFinite(n) && n <= 0) return "\u5DF2\u8017\u5C3D";
  return tone === "danger" ? "\u5373\u5C06\u8017\u5C3D" : tone === "warn" ? "\u504F\u4F4E" : "\u5145\u8DB3";
}
function UsageRefreshIcon() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("svg", { width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" })
  ] });
}
function looksLikeBareId(name) {
  const text = String(name || "").trim();
  return /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(text) || /^[0-9a-f]{32,}$/i.test(text);
}
function displayAccountName(name) {
  return looksLikeBareId(name) ? "\u5176\u4ED6\u8D26\u53F7" : name;
}
var usageCss = [
  ".cmc-usage-panel button{font:inherit}",
  ".cmc-usage-panel .cmc-usage-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(290px,100%),1fr));gap:8px;align-items:stretch}",
  ".cmc-usage-panel .cmc-usage-work-card{display:flex;flex-direction:column;width:100%;min-width:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1, Canvas);color:inherit;font:inherit;font-size:13px;line-height:1.5;box-sizing:border-box;container-type:inline-size;container-name:cmc-usage-card}",
  ".cmc-usage-panel .cmc-usage-work-card.is-disabled{opacity:.64}",
  ".cmc-usage-panel .cmc-usage-work-title{display:block;margin:0;font-size:14px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}",
  ".cmc-usage-panel .cmc-usage-work-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:6px;min-width:0}",
  ".cmc-usage-panel .cmc-usage-work-progress{flex:1 1 150px;min-width:0;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}",
  ".cmc-usage-panel .cmc-usage-work-time{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary, inherit);font-variant-numeric:tabular-nums;white-space:nowrap}",
  ".cmc-usage-panel .cmc-usage-work-note{display:block;margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary, inherit);overflow-wrap:anywhere}",
  ".cmc-usage-panel .cmc-usage-work-note.is-danger{color:var(--dsw-alias-state-error-primary,#d1242f)}",
  ".cmc-usage-panel .cmc-usage-state{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid transparent;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;white-space:nowrap;flex:none}",
  ".cmc-usage-panel .cmc-usage-state::before{flex:none;font-weight:700;line-height:1}",
  '.cmc-usage-panel .cmc-usage-state[data-state="running"]::before,.cmc-usage-panel .cmc-usage-state[data-state="pending"]::before{content:"";width:.5em;height:.5em;border-radius:50%;background:currentColor}',
  '.cmc-usage-panel .cmc-usage-state[data-state="running"]{color:var(--dsw-alias-state-success-primary,#238636)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="waiting_approval"]{color:#855300;border-color:color-mix(in srgb,#855300 40%,transparent);background:color-mix(in srgb,#855300 10%,transparent)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="waiting_approval"]::before{content:"!"}',
  '.cmc-usage-panel .cmc-usage-state[data-state="failed"]{color:var(--dsw-alias-state-error-primary,#d1242f);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 8%,transparent)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="failed"]::before{content:"\xD7"}',
  '.cmc-usage-panel .cmc-usage-state[data-state="cancelled"]::before{content:"\u25A0"}',
  ".cmc-usage-panel .cmc-usage-chip{padding:2px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 60%,transparent);color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;white-space:nowrap;flex:none}",
  ".cmc-usage-panel .acct-quotas{display:grid;grid-template-columns:minmax(0,1fr);gap:10px 16px;margin-top:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))}",
  "@container cmc-usage-card (min-width: 360px){.cmc-usage-panel .acct-quotas{grid-template-columns:repeat(2,minmax(0,1fr))}}",
  ".cmc-usage-panel .acct-qitem{display:flex;flex-direction:column;gap:6px;min-width:0}",
  ".cmc-usage-panel .acct-qhead{display:flex;align-items:baseline;justify-content:space-between;gap:6px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary, inherit)}",
  ".cmc-usage-panel .acct-qhead>span{min-width:0;overflow-wrap:anywhere}",
  ".cmc-usage-panel .acct-qhead>b{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary, inherit);font-weight:650}",
  ".cmc-usage-panel .acct-qitem.is-warn .acct-qhead>b{color:#855300}",
  ".cmc-usage-panel .acct-qitem.is-danger .acct-qhead>b{color:var(--dsw-alias-state-error-primary,#d1242f)}",
  ".cmc-usage-panel .acct-qmeter{appearance:none;-webkit-appearance:none;display:block;width:100%;height:5px;border:0;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.25));overflow:hidden}",
  ".cmc-usage-panel .acct-qmeter::-webkit-progress-bar{background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.25));border-radius:999px}",
  ".cmc-usage-panel .acct-qmeter::-webkit-progress-value{background:var(--dsw-alias-state-success-primary,#2da44e);border-radius:999px}",
  ".cmc-usage-panel .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-state-success-primary,#2da44e);border-radius:999px}",
  ".cmc-usage-panel .acct-qitem.is-warn .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-warn .acct-qmeter::-moz-progress-bar{background:#855300}",
  ".cmc-usage-panel .acct-qitem.is-danger .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-danger .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-state-error-primary,#d1242f)}",
  ".cmc-usage-panel .acct-qitem.is-muted .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-muted .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-border-l1, rgba(128,128,128,.4))}",
  ".cmc-usage-panel .acct-qreset{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-tertiary, inherit);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}",
  ".cmc-usage-panel .cmc-usage-subhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px;min-width:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary, inherit)}",
  ".cmc-usage-panel .cmc-usage-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px;min-width:0}",
  ".cmc-usage-panel .cmc-usage-empty{padding:32px 16px;color:var(--dsw-alias-label-tertiary, inherit);text-align:center;overflow-wrap:anywhere;font-size:13px}",
  ".cmc-usage-panel .cmc-usage-btn{font-size:12px;padding:4px 8px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4));background:transparent;color:inherit;flex:none;line-height:18px;white-space:nowrap}",
  ".cmc-usage-panel .cmc-usage-icon-btn{font-size:12px;padding:4px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4));background:transparent;color:inherit;flex:none;line-height:18px;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;box-sizing:border-box}",
  ".cmc-usage-panel button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 55%,var(--dsw-alias-fill-l1,transparent))}",
  ".cmc-usage-panel button:focus-visible{outline:2px solid var(--dsw-alias-state-info-primary,#2563eb);outline-offset:2px}",
  ".cmc-usage-panel button:disabled{opacity:.55;cursor:default}",
  ".cmc-usage-panel .cmc-usage-skeleton .acct-qreset{opacity:.6}",
  "@container cmc-usage-right (max-width: 480px){.cmc-usage-panel .cmc-usage-summary{display:none !important}.cmc-usage-panel .cmc-usage-work-card{padding:10px 12px}}",
  "@media (forced-colors: active){.cmc-usage-panel .cmc-usage-work-card,.cmc-usage-panel .cmc-usage-state,.cmc-usage-panel .cmc-usage-chip{border:1px solid CanvasText}.cmc-usage-panel .acct-qmeter{border:1px solid CanvasText;forced-color-adjust:none}.cmc-usage-panel .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qmeter::-moz-progress-bar{background:Highlight}.cmc-usage-panel :focus-visible{outline-color:Highlight}}"
].join("");
var styles = {
  root: {
    display: "flex",
    flexDirection: "column",
    width: "100%",
    height: "100%",
    maxHeight: "100%",
    minWidth: 0,
    boxSizing: "border-box",
    fontSize: "13px",
    lineHeight: "20px",
    color: "var(--dsw-alias-label-primary, inherit)"
  },
  // 照搬 huddle topBar：8px 16px 内边距、极细下边线、禁止换行，窄于 480px 时摘要由容器查询隐藏。
  titleBar: {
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
  title: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
  summary: {
    color: "var(--dsw-alias-label-tertiary, inherit)",
    fontSize: "12px",
    lineHeight: "18px",
    flex: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0
  },
  body: {
    flex: "1 1 auto",
    minHeight: 0,
    minWidth: 0,
    overflowY: "auto",
    overflowX: "hidden",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "8px 16px",
    boxSizing: "border-box"
  },
  error: {
    flex: "none",
    overflowWrap: "anywhere",
    marginTop: "8px",
    fontSize: "12px",
    lineHeight: "16px",
    color: "var(--dsw-alias-state-error-primary, #d1242f)"
  },
  notice: {
    flex: "none",
    marginTop: "8px",
    overflowWrap: "anywhere",
    fontSize: "12px",
    lineHeight: "16px",
    color: "var(--dsw-alias-label-secondary, inherit)"
  }
};
function QuotaItem({ quotaWindow }) {
  const hasPercent = hasFinitePercent(quotaWindow);
  const pct = hasPercent ? clampPercent(Number(quotaWindow.remainingPercent)) : null;
  const tone = quotaTone(pct);
  const label = windowShortLabel(quotaWindow.name);
  const resetText = quotaWindow.resetsAt ? formatShortTime(quotaWindow.resetsAt) : "";
  const meta = [resetText && resetText !== "\u2014" ? `\u91CD\u7F6E ${resetText}` : "", quotaWindow.detail].filter(Boolean).join(" \xB7 ");
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: `acct-qitem is-${tone}`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "acct-qhead", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { title: quotaWindow.name, children: label }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("b", { children: pct != null ? `${Math.round(pct)}% \xB7 ${quotaToneLabel(tone, pct)}` : "\u2014 \xB7 \u672A\u77E5" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("progress", { className: "acct-qmeter", max: 100, value: pct ?? 0, "aria-label": `${label}\u5269\u4F59` }),
    meta ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "acct-qreset", title: "\u989D\u5EA6\u91CD\u7F6E\u65F6\u95F4", children: meta }) : null
  ] });
}
function AccountPool({ account }) {
  const displayName = displayAccountName(account.name);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-usage-subhead", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { title: looksLikeBareId(account.name) ? void 0 : account.name, children: displayName }),
      account.active ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-chip", children: "\u5F53\u524D\u8D26\u53F7" }) : null,
      account.stale ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-chip", children: "\u5DF2\u8FC7\u671F\u5FEB\u7167" }) : null
    ] }),
    account.windows.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "acct-quotas", children: sortedWindows(account.windows).map((w, j) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotaItem, { quotaWindow: w }, `${w.name}-${j}`)) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-work-note", children: "\u6682\u65E0\u989D\u5EA6\u7A97\u53E3" }),
    account.error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-work-note is-danger", children: account.error }) : null
  ] });
}
function SourceTile({
  source,
  updatedAt,
  expanded,
  onToggle
}) {
  const accounts = source.accounts;
  const primaryIndex = accounts.length ? Math.max(0, accounts.findIndex((a) => a.active)) : -1;
  const primary = primaryIndex >= 0 ? accounts[primaryIndex] : void 0;
  const others = primary ? accounts.filter((_, i) => i !== primaryIndex) : [];
  const finite = primary ? primary.windows.filter(hasFinitePercent).sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent)) : [];
  const ordered = primary ? sortedWindows(primary.windows) : [];
  const shown = finite.length ? finite.slice(0, 2) : ordered.slice(0, 2);
  const shownSet = new Set(shown);
  const extraPrimary = ordered.filter((w) => !shownSet.has(w));
  const hiddenCount = extraPrimary.length + others.reduce((n, a) => n + 1 + a.windows.length, 0);
  const poolWindows = expanded ? [...shown, ...extraPrimary] : shown;
  const primaryName = primary ? displayAccountName(primary.name) : "";
  const actionText = primary ? [primaryName ? accountShortName(primaryName) : "", primary.active ? "\u5F53\u524D\u8D26\u53F7" : ""].filter(Boolean).join(" \xB7 ") : "\u6682\u65E0\u8D26\u6237";
  const noteParts = [
    primary?.stale ? "\u5DF2\u8FC7\u671F\u5FEB\u7167" : "",
    !source.enabled ? "\u5DF2\u505C\u7528" : "",
    !source.supported ? "\u4E0D\u652F\u6301\u5237\u65B0" : ""
  ].filter(Boolean);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: `cmc-usage-work-card${source.enabled ? "" : " is-disabled"}`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-title", title: source.label, children: source.label }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "cmc-usage-work-meta", children: [
      source.refreshing ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-state", "data-state": "running", children: "\u5237\u65B0\u4E2D\u2026" }) : null,
      primary?.stale ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-state", "data-state": "waiting_approval", children: "\u5DF2\u8FC7\u671F\u5FEB\u7167" }) : null,
      !source.enabled ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-state", "data-state": "cancelled", children: "\u5DF2\u505C\u7528" }) : null,
      actionText ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-progress", children: actionText }) : null,
      formatRelativeTime(updatedAt) ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-time", children: formatRelativeTime(updatedAt) }) : null
    ] }),
    noteParts.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-note", children: noteParts.join(" \xB7 ") }) : null,
    source.error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-note is-danger", children: source.error }) : null,
    primary ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      poolWindows.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "acct-quotas", children: poolWindows.map((w, j) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotaItem, { quotaWindow: w }, `${w.name}-${j}`)) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-work-note", children: "\u6682\u65E0\u989D\u5EA6\u7A97\u53E3" }),
      primary.error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-work-note is-danger", children: primary.error }) : null,
      expanded ? others.map((account, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(AccountPool, { account }, `${account.name}-${i}`)) : null
    ] }) : !source.error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-work-note", children: "\u6682\u65E0\u8D26\u6237" }) : null,
    hiddenCount > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-usage-actions", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: "1 1 auto" } }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-usage-btn", "aria-expanded": expanded, onClick: onToggle, children: expanded ? "\u6536\u8D77" : `\u5C55\u5F00\u5176\u4F59 ${hiddenCount} \u4E2A` })
    ] }) : null
  ] });
}
function SkeletonTile() {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", { className: "cmc-usage-work-card cmc-usage-skeleton", role: "status", "aria-label": "\u6B63\u5728\u8BFB\u53D6", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-title", children: "\u8BFB\u53D6\u4E2D" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-meta", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-work-progress", children: "\u2014" }) }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "acct-quotas", children: [0, 1].map((i) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "acct-qitem is-muted", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "acct-qhead", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u2014" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("b", { children: "\u2014" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("progress", { className: "acct-qmeter", max: 100, value: 35, style: { opacity: 0.45 } }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "acct-qreset", children: "\u2014" })
    ] }, i)) })
  ] });
}
function UsagePanel({
  sources,
  updatedAt = "",
  error = "",
  notice = "",
  loading = false,
  onRefreshAll,
  onRefresh,
  className = ""
}) {
  const list = sources ?? [];
  const sampledShort = formatShortTime(updatedAt);
  const sampledAt = !updatedAt ? "" : sampledShort === "\u2014" ? updatedAt.trim() : sampledShort;
  const hasSources = sources !== void 0;
  const showReading = !hasSources && !error;
  const refreshingAll = loading || list.some((source) => source.refreshing);
  const [expandedMap, setExpandedMap] = React.useState({});
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: `cmc-usage-panel${className ? ` ${className}` : ""}`, style: styles.root, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: usageCss }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.titleBar, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.title, children: "\u989D\u5EA6\u603B\u89C8" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "cmc-usage-summary", style: styles.summary, children: sampledAt ? `\u66F4\u65B0\u4E8E ${sampledAt}` : list.length ? `${list.length} \u4E2A\u6765\u6E90` : "" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: "1 1 auto", minWidth: "0" } }),
      onRefreshAll ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-usage-btn", disabled: refreshingAll, onClick: onRefreshAll, children: "\u5237\u65B0\u6240\u6709\u989D\u5EA6" }) : null,
      onRefresh ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "cmc-usage-icon-btn",
          "aria-label": "\u5237\u65B0\u989D\u5EA6",
          title: "\u5237\u65B0\u989D\u5EA6",
          disabled: loading,
          onClick: onRefresh,
          children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(UsageRefreshIcon, {})
        }
      ) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.body, children: showReading ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-grid", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(SkeletonTile, {}) }) : !hasSources ? null : list.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-usage-grid", children: list.map((source, i) => {
      const key = `${source.source || source.label}-${i}`;
      return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        SourceTile,
        {
          source,
          updatedAt,
          expanded: expandedMap[key] === true,
          onToggle: () => setExpandedMap((prev) => ({ ...prev, [key]: !prev[key] }))
        },
        key
      );
    }) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "cmc-usage-empty", children: "\u6682\u65E0\u989D\u5EA6\u6570\u636E" }) }),
    notice ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.notice, role: "status", children: notice }) : null,
    error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.error, role: "alert", children: error }) : null
  ] });
}
var usageTitleStyles = { bar: styles.titleBar, title: styles.title, summary: styles.summary };

// plugins-src/@cmc/usage/src/Statistics.tsx
var React3 = __toESM(require("react"), 1);

// plugins-src/@cmc/usage/src/ModelRanking.tsx
var React2 = __toESM(require("react"), 1);
var import_jsx_runtime2 = require("react/jsx-runtime");
var asRow = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};
var asRows = (v) => Array.isArray(v) ? v.map(asRow) : [];
var numOrNull = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
var strOrEmpty = (v) => typeof v === "string" && v !== "null" ? v : "";
var SORTS = [
  ["total", "\u603B Token"],
  ["records", "\u8BB0\u5F55\u6570"],
  ["output", "\u8F93\u51FA"],
  ["reasoning", "\u63A8\u7406"]
];
function displayModelName(rawId) {
  const full = shortModelName(rawId || "\u672A\u8BB0\u5F55\u6A21\u578B");
  const at = full.indexOf(" \xB7 ");
  return at >= 0 ? { name: full.slice(at + 3), harnessHint: full.slice(0, at) } : { name: full, harnessHint: "" };
}
function providersOf(row, sourceForAccount, harnesses) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const part of strOrEmpty(row.provider).split("\u3001")) {
    const label = providerDisplay(part, sourceForAccount);
    if (!label || seen.has(label.toLowerCase())) continue;
    if (harnesses.some((h) => h.toLowerCase() === label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out;
}
function sourcesOf(row) {
  return (Array.isArray(row.sources) ? row.sources : []).map(String).filter(Boolean);
}
function DetailMetric({ label, value }) {
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { minWidth: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-metric-label", children: label }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }, children: value })
  ] });
}
function ModelRanking({ data, source, onCalls, tpsIndex }) {
  const [sortBy, setSortBy] = React2.useState("total");
  const [query, setQuery] = React2.useState("");
  const [expanded, setExpanded] = React2.useState({});
  const root = asRow(data);
  const models = asRows(root.models);
  const details = asRows(root.modelDetails);
  const coverage = asRow(root.coverage);
  const grandTotal = models.reduce((sum, r) => sum + (numOrNull(r[sortBy]) ?? 0), 0);
  const detailsByKey = React2.useMemo(() => {
    const map = /* @__PURE__ */ new Map();
    for (const row of details) {
      const key = modelKey(strOrEmpty(row.id));
      if (!key) continue;
      const list = map.get(key) || [];
      list.push(row);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => (numOrNull(b.total) ?? 0) - (numOrNull(a.total) ?? 0));
    return map;
  }, [details]);
  const filtered = React2.useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = models.filter((row) => {
      if (!q) return true;
      const { name, harnessHint } = displayModelName(strOrEmpty(row.id));
      const haystack = [
        strOrEmpty(row.id),
        name,
        harnessHint,
        strOrEmpty(row.provider),
        ...sourcesOf(row).map((s) => sourceLabel(s)),
        ...source && source !== "all" ? [sourceLabel(source)] : []
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
    const metric = (r) => numOrNull(r[sortBy]) ?? 0;
    return rows.sort((a, b) => metric(b) - metric(a));
  }, [models, query, sortBy, source]);
  const maxMetric = React2.useMemo(
    () => Math.max(1, ...filtered.map((r) => numOrNull(r[sortBy]) ?? 0)),
    [filtered, sortBy]
  );
  const toggle = (key) => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  const openCalls = (modelId, callSource) => {
    if (typeof onCalls === "function" && modelId) onCalls(modelId, callSource);
  };
  if (coverage.available === false) {
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-card", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-muted", children: "\u672C\u673A\u5C1A\u672A\u53D1\u73B0\u6B64\u6765\u6E90\u7684\u7528\u91CF\u6570\u636E\u5E93" }) });
  }
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", minWidth: 0 }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { className: "cmc-stat-field", style: { flex: "1 1 160px" }, children: [
        "\u641C\u7D22\u6A21\u578B",
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "input",
          {
            value: query,
            type: "search",
            placeholder: "\u6A21\u578B\u540D\u3001\u6765\u6E90\u6216\u63D0\u4F9B\u5546",
            "aria-label": "\u641C\u7D22\u6A21\u578B",
            onChange: (e) => setQuery(e.target.value)
          }
        )
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { flex: "0 1 auto", minWidth: 0 }, role: "group", "aria-label": "\u6392\u5E8F\u65B9\u5F0F", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-seg", children: SORTS.map(([value, label]) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        "button",
        {
          type: "button",
          "aria-pressed": sortBy === value ? "true" : "false",
          onClick: () => {
            if (value !== sortBy) setSortBy(value);
          },
          children: label
        },
        value
      )) }) })
    ] }),
    !models.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-card", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-muted", children: "\u5F53\u524D\u8303\u56F4\u6682\u65E0\u6A21\u578B\u8BB0\u5F55" }) }) : !filtered.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-card", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "cmc-stat-muted", children: [
      "\u6CA1\u6709\u5339\u914D\u300C",
      query.trim(),
      "\u300D\u7684\u6A21\u578B"
    ] }) }) : filtered.map((model, index) => {
      const rawId = strOrEmpty(model.id);
      const { name, harnessHint } = displayModelName(rawId);
      const key = modelKey(rawId) || rawId || String(index);
      const isOpen = expanded[key] === true;
      const modelSources = sourcesOf(model);
      const harnesses = [.../* @__PURE__ */ new Set([
        ...modelSources.filter((s) => s !== "all").map((s) => sourceLabel(s)),
        ...harnessHint && !modelSources.length ? [harnessHint] : [],
        ...source && source !== "all" && !modelSources.length ? [sourceLabel(source)] : []
      ])];
      const providers = providersOf(model, "", harnesses);
      const barValue = numOrNull(model[sortBy]) ?? 0;
      const share = grandTotal > 0 ? fmtPercent1(barValue / grandTotal * 100) : "\u2014";
      const canQuery = Boolean(rawId && rawId !== "\u672A\u8BB0\u5F55\u6A21\u578B" && rawId !== "unknown");
      const barPct = Math.min(100, barValue / maxMetric * 100);
      const aggTps = modelSources.length === 1 && modelSources[0] === "codex" ? tpsIndex?.get(key) : source === "codex" && !modelSources.length ? tpsIndex?.get(key) : void 0;
      const meta = [
        sortBy === "records" ? fmtCount(model.total) + " Token" : fmtInt(model.records) + " \u6761\u8BB0\u5F55",
        `\u547D\u4E2D ${cacheHitRate(model.input, model.cached)}`,
        aggTps != null ? `TPS ${aggTps.toFixed(1)}` : ""
      ].filter(Boolean).join(" \xB7 ");
      const matched = detailsByKey.get(key);
      const detailRows = matched?.length ? matched.map((row) => ({ row, detailSource: sourcesOf(row)[0] || source || "all" })) : [{
        row: model,
        detailSource: modelSources.length === 1 ? modelSources[0] : source && source !== "all" ? source : modelSources[0] || "all"
      }];
      return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "cmc-stat-card", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "button",
          {
            type: "button",
            "aria-expanded": isOpen,
            onClick: () => toggle(key),
            style: { display: "block", width: "100%", textAlign: "left", border: 0, background: "transparent", color: "inherit", padding: 0, cursor: "pointer" },
            children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "cmc-stat-rowline", style: { alignItems: "flex-start" }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: { flex: "none", width: 24, textAlign: "right", fontVariantNumeric: "tabular-nums", color: "var(--dsw-alias-label-tertiary,inherit)" }, children: index + 1 }),
              /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
                /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: name }),
                harnesses.length || providers.length ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-muted", children: [harnesses.join(" \xB7 "), providers.join(" \xB7 ")].filter(Boolean).join(" \xB7 ") }) : null
              ] }),
              /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { flex: "none", textAlign: "right" }, children: [
                /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { fontSize: 18, fontWeight: 600, fontVariantNumeric: "tabular-nums", lineHeight: 1.25 }, children: sortBy === "records" ? fmtInt(barValue) : fmtCount(barValue) }),
                /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "cmc-stat-muted", style: { fontSize: 11 }, children: [
                  SORTS.find(([id]) => id === sortBy)?.[1],
                  " \xB7 ",
                  share
                ] })
              ] }),
              /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { "aria-hidden": "true", style: { flex: "none", color: "var(--dsw-alias-label-tertiary,inherit)" }, children: isOpen ? "\u25B4" : "\u25BE" })
            ] })
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-bar", style: { marginTop: 6 }, "aria-hidden": "true", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("i", { style: { width: `${barPct.toFixed(1)}%` } }) }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: meta }),
        isOpen ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { marginTop: 10 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "cmc-stat-rowline", style: { flexWrap: "wrap" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: { flex: "1 1 auto", fontWeight: 600 }, children: "\u5206\u6765\u6E90\u7528\u91CF" }),
            detailRows.length > 1 && canQuery && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "cmc-stat-btn", onClick: () => openCalls(rawId, "all"), children: "\u5168\u90E8\u6765\u6E90\u8C03\u7528" })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }, children: detailRows.map(({ row, detailSource }, di) => {
            const label = sourceLabel(detailSource);
            const detailProviders = providersOf(row, label, [label]);
            const dTotal = numOrNull(row.total);
            const dTps = detailSource === "codex" ? tpsIndex?.get(modelKey(strOrEmpty(row.id))) : void 0;
            const detailId = strOrEmpty(row.id) || rawId;
            return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
              "div",
              {
                style: {
                  padding: "8px 10px",
                  border: "1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))",
                  borderRadius: 8,
                  background: "color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 8%,transparent)",
                  minWidth: 0
                },
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "cmc-stat-rowline", children: [
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { style: { flex: "1 1 auto", minWidth: 0, fontWeight: 600, overflowWrap: "anywhere" }, children: label }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("b", { style: { flex: "none", fontVariantNumeric: "tabular-nums" }, children: [
                      fmtCount(dTotal),
                      " Token"
                    ] })
                  ] }),
                  /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { style: { display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "6px 14px", marginTop: 8 }, children: [
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u8BB0\u5F55\u6570", value: fmtInt(row.records) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u547D\u4E2D", value: cacheHitRate(row.input, row.cached) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u8F93\u5165", value: fmtCount(row.input) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u8F93\u51FA", value: fmtCount(row.output) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u63A8\u7406", value: fmtCount(row.reasoning) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u7F13\u5B58\u8BFB\u53D6", value: fmtCount(row.cached) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u7F13\u5B58\u5199\u5165", value: fmtCount(row.cacheWrite) }),
                    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "\u63D0\u4F9B\u5546", value: detailProviders.length ? detailProviders.join(" \xB7 ") : "\u2014" }),
                    dTps != null ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DetailMetric, { label: "TPS", value: dTps.toFixed(1) }) : null
                  ] }),
                  /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { style: { marginTop: 8 }, children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: !canQuery, onClick: () => openCalls(detailId, detailSource), children: detailRows.length > 1 ? "\u53EA\u770B" + label + "\u8C03\u7528" : "\u67E5\u770B\u8C03\u7528\u660E\u7EC6" }) })
                ]
              },
              `${detailSource}-${detailId}-${di}`
            );
          }) })
        ] }) : null
      ] }, `${rawId || name}-${index}`);
    })
  ] });
}

// plugins-src/@cmc/usage/src/Statistics.tsx
var import_jsx_runtime3 = require("react/jsx-runtime");
var ROOT = "/api/mobile-management/statistics/";
var obj = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};
var arr = (v) => Array.isArray(v) ? v.map(obj) : [];
var num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
var str = (v) => typeof v === "string" && v !== "null" ? v : "";
var TABS = [
  ["tokens", "\u7528\u91CF"],
  ["rank", "\u6A21\u578B\u6392\u884C"],
  ["requests", "\u8C03\u7528\u660E\u7EC6"],
  ["analysis", "\u5206\u6790"],
  ["overview", "\u989D\u5EA6"]
];
var ANALYSIS = [
  ["speed", "\u901F\u5EA6"],
  ["activity", "\u6D3B\u8DC3"],
  ["sessions", "\u4F1A\u8BDD"],
  ["tools", "\u5DE5\u5177"],
  ["skills", "\u6280\u80FD"],
  ["changes", "\u6539\u52A8"]
];
var RANGES = [
  ["today", "\u4ECA\u5929"],
  ["yesterday", "\u6628\u5929"],
  ["week", "\u672C\u5468"],
  ["month", "\u672C\u6708"],
  ["year", "\u4ECA\u5E74"],
  ["custom", "\u65F6\u95F4\u6BB5"]
];
var REQUEST_RANGES = RANGES;
var SOURCES = [
  ["all", "\u5168\u90E8\u6765\u6E90"],
  ["codex", "Codex"],
  ["agy", "Antigravity"],
  ["claude", "Claude Code"],
  ["zcode", "ZCode"],
  ["grok", "Grok"],
  ["hermes", "Hermes"],
  ["deepseek", "DeepSeek"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["research", "\u81EA\u52A8\u79D1\u7814 Agent"]
];
var REQUEST_SOURCES = [
  ["all", "\u5168\u90E8\u6765\u6E90"],
  ["codex", "Codex"],
  ["router", "\u7F51\u5173\u8BF7\u6C42"],
  ...SOURCES.slice(2)
];
var REQUEST_PURPOSES = [
  ["all", "\u5168\u90E8\u8BF7\u6C42"],
  ["normal", "\u65E5\u5E38"],
  ["compact", "\u538B\u7F29"],
  ["branch-summary", "\u5206\u652F\u6458\u8981"],
  ["warmup", "\u9884\u70ED"],
  ["test", "\u6D4B\u8BD5"]
];
var REQUEST_PROTOCOLS = [
  ["all", "\u5168\u90E8\u534F\u8BAE"],
  ["response", "Responses"],
  ["anthropic", "Anthropic"],
  ["completion", "Completions"],
  ["gemini", "Gemini"]
];
var QUOTA_SOURCES = [
  ["codex", "Codex"],
  ["agy", "Antigravity"],
  ["claude", "Claude Code"],
  ["zcode", "ZCode"],
  ["ecnu", "ECNU"],
  ["opencode", "OpenCode"]
];
var QUOTA_DAYS = [["1", "\u8FD1 24 \u5C0F\u65F6"], ["7", "\u8FD1 7 \u5929"], ["30", "\u8FD1 30 \u5929"], ["90", "\u8FD1 90 \u5929"]];
var sourceLabel = (id) => SOURCES.find(([v]) => v === id)?.[1] || REQUEST_SOURCES.find(([v]) => v === id)?.[1] || id;
function fmtCount(v) {
  const n = num(v);
  if (n == null) return "\u2014";
  const value = Math.round(n);
  if (value >= 1e8) return trim1(value / 1e8) + "\u4EBF";
  if (value >= 1e4) return trim1(value / 1e4) + "\u4E07";
  return String(value);
}
function trim1(n) {
  return n.toFixed(1).replace(/\.0$/, "");
}
function fmtInt(v) {
  const n = num(v);
  return n == null ? "\u2014" : Math.round(n).toLocaleString("en-US");
}
function fmtMoney(v) {
  const n = num(v);
  if (n == null) return "\u2014";
  if (n > 0 && n < 1e-6) return "<$0.000001";
  return "$" + n.toFixed(n > 0 && n < 0.01 ? 6 : 2);
}
function fmtPercent1(v) {
  return v == null || !Number.isFinite(v) ? "\u2014" : `${v.toFixed(1)}%`;
}
function fmtRate(v) {
  const n = num(v);
  return n == null ? "\u2014" : `${n.toFixed(1)} Token/s`;
}
function fmtDurationMs(v) {
  const n = num(v);
  return n == null ? "\u2014" : `${(n / 1e3).toFixed(2)} s`;
}
function fmtSeconds(v) {
  const n = num(v);
  return n == null ? "\u2014" : `${(n / 1e3).toFixed(2)} \u79D2`;
}
function fmtTimeMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "\u2014";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "\u2014";
  const pad = (x) => String(x).padStart(2, "0");
  const sameYear = d.getFullYear() === (/* @__PURE__ */ new Date()).getFullYear();
  return `${sameYear ? "" : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtTimeFullMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "\u2014";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "\u2014";
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
var msOf = (v, seconds) => {
  const n = num(v);
  return n == null ? null : n * (seconds ? 1e3 : 1);
};
function fmtClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function cacheHitRate(input, cached) {
  const i = num(input);
  const c = num(cached);
  return i != null && c != null && i > 0 && c >= 0 && c <= i ? `${(c / i * 100).toFixed(1)}%` : "\u2014";
}
function shortModelName(raw) {
  return raw.split(" \xB7 ").map((part) => part.split("::").pop().trim()).join(" \xB7 ");
}
function modelKey(raw) {
  const key = shortModelName(raw).split(" \xB7 ").pop().split("/").pop().trim().toLowerCase();
  return /^gemini(?:[-\s]|$)/.test(key) ? key.replace(/\s*\((?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)\)\s*$/, "").replace(/[-_\s](?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)$/, "").replace(/\s+/g, "-") : key;
}
function providerDisplay(raw, source) {
  const value = raw.trim();
  if (value.startsWith("local_")) return "\u672C\u5730\u7F51\u5173";
  if (value.startsWith("account:")) return source || "\u8D26\u53F7";
  if (value) {
    switch (value.toLowerCase()) {
      case "openai":
        return "OpenAI";
      case "anthropic":
        return "Anthropic";
      case "google":
        return "Google";
      case "deepseek":
        return "DeepSeek";
      case "xai":
        return "xAI";
      default:
        return value;
    }
  }
  return "";
}
function providerLabel(row) {
  const named = str(row.providerName);
  if (named) return named;
  const provider = str(row.provider);
  if (provider) return providerDisplay(provider, "") || provider;
  switch (str(row.source)) {
    case "codex":
    case "router":
      return str(row.source) === "router" ? "\u7F51\u5173" : "OpenAI";
    case "agy":
      return "Google";
    case "claude":
      return "Anthropic";
    case "grok":
      return "xAI";
    default:
      return sourceLabel(str(row.source)) === str(row.source) ? "" : sourceLabel(str(row.source));
  }
}
function tierLabel(v) {
  return v === "fast" || v === "priority" ? "Fast" : v === "standard" || v === "default" ? "\u6807\u51C6" : v === "ultrafast" ? "Ultrafast" : v;
}
function effortLabel(v) {
  return v;
}
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7535\u8111\u63A7\u5236\u53F0\u6682\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u7535\u8111\u8FDE\u63A5";
  }
  return message ? message.slice(0, 300) : "\u7EDF\u8BA1\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u8BD5";
}
function localInputValue(d) {
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function queryString(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== void 0 && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}
function optLabel(options, value) {
  return options.find(([v]) => v === value)?.[1] || (value === "all" ? "\u5168\u90E8" : value === "missing" ? "\u65E0\u7B49\u7EA7" : value === "pending" ? "\u5F85\u56DE\u586B" : value.replace(/^v:/, ""));
}
function serverOptions(rows) {
  const base = [["all", "\u5168\u90E8"]];
  for (const row of arr(rows)) {
    const v = str(row.value);
    const l = str(row.label);
    if (v && l && !base.some(([x]) => x === v)) base.push([v, v === "fast" ? "Fast" : v === "standard" ? "\u6807\u51C6" : l]);
  }
  return base;
}
var css = [
  ".cmc-statistics-panel{container-type:inline-size;container-name:cmc-stats;min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5}",
  ".cmc-statistics-panel button,.cmc-statistics-panel input,.cmc-statistics-panel select{font:inherit}",
  ".cmc-statistics-panel :focus-visible{outline:2px solid var(--dsw-alias-state-info-primary,#2563eb);outline-offset:2px}",
  ".cmc-statistics-panel .cmc-stat-seg{display:flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 10%,transparent);scrollbar-width:none}",
  ".cmc-statistics-panel .cmc-stat-seg::-webkit-scrollbar{display:none}",
  ".cmc-statistics-panel .cmc-stat-seg button{flex:1 0 auto;border:0;border-radius:7px;padding:5px 8px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font-size:13px;white-space:nowrap;cursor:pointer}",
  '.cmc-statistics-panel .cmc-stat-seg button[aria-pressed="true"]{background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-state-info-primary,#2563eb);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}',
  ".cmc-statistics-panel .cmc-stat-card{padding:12px 14px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);min-width:0;box-sizing:border-box}",
  ".cmc-statistics-panel .cmc-stat-card-title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;line-height:1.35;min-width:0}",
  ".cmc-statistics-panel .cmc-stat-muted{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
  ".cmc-statistics-panel .cmc-stat-error{color:var(--dsw-alias-state-error-primary,#d1242f);font-size:12px;overflow-wrap:anywhere}",
  ".cmc-statistics-panel .cmc-stat-ok{color:var(--dsw-alias-state-success-primary,#238636);font-size:12px;overflow-wrap:anywhere}",
  ".cmc-statistics-panel .cmc-stat-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(113px,100%),1fr));gap:10px 14px;margin-top:10px}",
  ".cmc-statistics-panel .cmc-stat-metric-label{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".cmc-statistics-panel .cmc-stat-metric-value{font-size:17px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}",
  ".cmc-statistics-panel .cmc-stat-hero-count{font-size:30px;font-weight:600;line-height:1.15;letter-spacing:-.5px;font-variant-numeric:tabular-nums}",
  ".cmc-statistics-panel .cmc-stat-rowline{display:flex;align-items:center;gap:8px;min-width:0}",
  ".cmc-statistics-panel .cmc-stat-hr{border:0;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));margin:10px 0}",
  ".cmc-statistics-panel .cmc-stat-btn{font-size:12px;padding:4px 10px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:transparent;color:inherit;line-height:18px;white-space:nowrap;flex:none}",
  ".cmc-statistics-panel .cmc-stat-icon-btn{width:28px;height:28px;padding:3px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:transparent;color:inherit;flex:none}",
  ".cmc-statistics-panel button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 55%,var(--dsw-alias-fill-l1,transparent))}",
  ".cmc-statistics-panel button:disabled,.cmc-statistics-panel select:disabled,.cmc-statistics-panel input:disabled{opacity:.55;cursor:default}",
  ".cmc-statistics-panel .cmc-stat-field{display:flex;flex-direction:column;gap:4px;flex:1 1 120px;min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
  ".cmc-statistics-panel .cmc-stat-field select,.cmc-statistics-panel .cmc-stat-field input{min-height:28px;padding:3px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:var(--dsw-alias-fill-l1,Canvas);color:inherit;min-width:0;width:100%;box-sizing:border-box;font-size:13px}",
  ".cmc-statistics-panel .cmc-stat-bar{height:3px;border-radius:999px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.3));overflow:hidden}",
  ".cmc-statistics-panel .cmc-stat-bar>i{display:block;height:100%;background:var(--dsw-alias-state-info-primary,#2563eb)}",
  ".cmc-statistics-panel .cmc-stat-tag{display:inline-flex;padding:1px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));border-radius:999px;font-size:11px;color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;flex:none}",
  ".cmc-statistics-panel .cmc-stat-heat{display:grid;grid-auto-flow:column;grid-template-rows:repeat(7,12px);gap:3px;width:max-content}",
  ".cmc-statistics-panel .cmc-stat-heat>i{width:11px;height:12px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 16%,transparent)}",
  "@container cmc-stats (max-width:480px){.cmc-statistics-panel .cmc-stat-hero-count{font-size:26px}.cmc-statistics-panel .cmc-stat-seg button{padding:5px 6px;font-size:12px}}",
  ".cmc-statistics-panel .cmc-stat-src{display:flex;align-items:center;gap:16px;margin-top:10px;min-width:0}",
  ".cmc-statistics-panel .cmc-stat-donut{position:relative;flex:none;width:148px;height:148px;border-radius:50%;corner-shape:round!important;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent)}",
  ".cmc-statistics-panel .cmc-stat-donut-hole{position:absolute;inset:22px;border-radius:50%;corner-shape:round!important;background:linear-gradient(var(--dsw-alias-fill-l1,Canvas),var(--dsw-alias-fill-l1,Canvas)),var(--dsw-alias-bg-base,Canvas);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:6px;box-sizing:border-box;overflow:hidden}",
  ".cmc-statistics-panel .cmc-stat-donut-num{font-size:22px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;max-width:100%}",
  ".cmc-statistics-panel .cmc-stat-donut-label{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}",
  ".cmc-statistics-panel .cmc-stat-src-legend{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:7px;margin:0;padding:0;list-style:none}",
  ".cmc-statistics-panel .cmc-stat-src-line{display:flex;align-items:center;gap:8px;min-width:0}",
  ".cmc-statistics-panel .cmc-stat-src-dot{width:9px;height:9px;border-radius:50%;corner-shape:round!important;flex:none}",
  ".cmc-statistics-panel .cmc-stat-src-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".cmc-statistics-panel .cmc-stat-src-qty{flex:none;font-variant-numeric:tabular-nums;font-weight:600}",
  ".cmc-statistics-panel .cmc-stat-src-pct{flex:none;width:52px;text-align:right;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums;font-size:12px}",
  ".cmc-statistics-panel .cmc-stat-src-sub{margin:1px 0 0 17px;color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;line-height:1.45;overflow-wrap:anywhere}",
  ".cmc-statistics-panel .cmc-stat-src-zero{margin-top:10px}",
  ".cmc-statistics-panel .cmc-stat-src-zero>summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px}",
  ".cmc-statistics-panel .cmc-stat-src-zero-list{display:flex;flex-direction:column;gap:4px;margin-top:6px}",
  "@container cmc-stats (max-width:480px){.cmc-statistics-panel .cmc-stat-src{flex-direction:column;align-items:stretch}.cmc-statistics-panel .cmc-stat-donut{margin:0 auto;width:132px;height:132px}.cmc-statistics-panel .cmc-stat-src-legend{width:100%}}",
  ".cmc-stat-tabs{display:flex;flex-wrap:wrap;gap:0 20px;flex:none;align-items:center;padding:0 16px;border-bottom:1px solid var(--dsw-alias-border-l1,#8884)}",
  ".cmc-stat-tabs>button{position:relative;padding:8px 2px 10px;border:0!important;border-radius:0!important;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;font-size:13px;line-height:1.2;white-space:nowrap}",
  ".cmc-stat-tabs>button[aria-selected=true],.cmc-stat-tabs>button:hover{color:var(--dsw-alias-state-info-primary,#2563eb)}",
  ".cmc-stat-tabs>button[aria-selected=true]{font-weight:600}",
  '.cmc-stat-tabs>button[aria-selected=true]::after{content:"";position:absolute;inset:auto 0 -1px;height:2px;background:currentColor;border-radius:2px}',
  ".cmc-statistics-panel .cmc-stat-icon-btn{width:28px;height:28px;box-sizing:border-box;padding:4px;line-height:18px;flex:none}",
  ".cmc-statistics-panel [hidden]{display:none!important}",
  ".cmc-statistics-panel .cmc-stat-card{flex:none}",
  "@container cmc-stats (max-width: 606px){.cmc-stat-tabs{display:grid;grid-template-columns:repeat(5,auto);justify-content:space-between;gap:0 6px}.cmc-stat-tabs>button{padding:7px 1px;justify-self:start}.cmc-stat-updated{display:none}}",
  "@container cmc-stats (max-width:320px){.cmc-stat-tabs{gap:0 2px}.cmc-stat-tabs>button{font-size:12px}}",
  '@media (forced-colors:active){.cmc-statistics-panel .cmc-stat-card,.cmc-statistics-panel .cmc-stat-seg button[aria-pressed="true"]{border:1px solid CanvasText}.cmc-statistics-panel :focus-visible{outline-color:Highlight}.cmc-statistics-panel .cmc-stat-donut,.cmc-statistics-panel .cmc-stat-src-dot{forced-color-adjust:none}}'
].join("");
var PALETTE = ["var(--dsw-alias-state-info-primary,#2563eb)", "#7c5cd6", "#1593b0", "#c47b24", "#3a9a77", "#c65483", "#6b7f9e", "#947143", "#687dd5", "#9e718e"];
function Seg({ options, value, onChange, label }) {
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-seg", role: "group", "aria-label": label, children: options.map(([v, l]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", "aria-pressed": value === v ? "true" : "false", onClick: () => {
    if (v !== value) onChange(v);
  }, children: l }, v)) });
}
function Field({ label, value, options, onChange, disabled }) {
  const opts = options.some(([v]) => v === value) ? options : [...options, [value, optLabel(options, value)]];
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "cmc-stat-field", children: [
    label,
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("select", { value, disabled, onChange: (e) => onChange(e.target.value), children: opts.map(([v, l]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("option", { value: v, children: l }, v)) })
  ] });
}
function Card({ title, aside, children }) {
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("section", { className: "cmc-stat-card", children: [
    title || aside ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-card-title", style: { justifyContent: "space-between" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, children: title }),
      aside ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "none", fontSize: 11, fontWeight: 400 }, children: aside }) : null
    ] }) : null,
    children
  ] });
}
function Metrics({ items }) {
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-metrics", children: items.map(([label, value]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { minWidth: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-metric-label", children: label }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-metric-value", children: value })
  ] }, label)) });
}
function LineChart({ points, labels, percent }) {
  if (!points.length) return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 8 }, children: "\u5F53\u524D\u8303\u56F4\u6682\u65E0\u66F2\u7EBF\u8BB0\u5F55" });
  const stride = points.length > 120 ? Math.ceil(points.length / 120) : 1;
  const shown = points.filter((_, i) => i % stride === 0 || i === points.length - 1);
  const max = percent ? 100 : Math.max(1, ...shown.flatMap((p) => p.values.filter((v) => v != null)));
  const W = 320;
  const H = 150;
  const padL = 6;
  const padR = 6;
  const padT = 8;
  const padB = 16;
  const x = (i) => shown.length <= 1 ? W / 2 : padL + (W - padL - padR) * i / (shown.length - 1);
  const y = (v) => padT + (1 - Math.min(v, max) / max) * (H - padT - padB);
  const ticks = [0, Math.floor(shown.length / 2), shown.length - 1].filter((v, i, a) => a.indexOf(v) === i);
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: 8 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { display: "flex", gap: 12, flexWrap: "wrap", fontSize: 10 }, children: labels.map((label, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: { color: PALETTE[i % PALETTE.length] }, children: [
      "\u25CF ",
      label
    ] }, label)) }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", height: "150", role: "img", "aria-label": `${labels.join("\u3001")}\u8D8B\u52BF\u56FE`, children: [
      [padT, (padT + H - padB) / 2, H - padB].map((gy) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("line", { x1: padL, x2: W - padR, y1: gy, y2: gy, stroke: "var(--dsw-alias-border-l1,rgba(128,128,128,.3))", strokeWidth: "0.7" }, gy)),
      labels.map((_, li) => {
        let prev = null;
        const segs = [];
        shown.forEach((p, i) => {
          const v = p.values[li];
          if (v == null) {
            prev = null;
            return;
          }
          const seg = `${prev ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
          segs.push(seg);
          prev = seg;
        });
        return segs.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("path", { d: segs.join(" "), fill: "none", stroke: PALETTE[li % PALETTE.length], strokeWidth: "1.8", vectorEffect: "non-scaling-stroke" }, li) : null;
      }),
      ticks.map((i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("text", { x: x(i), y: H - 4, textAnchor: i === 0 ? "start" : i === shown.length - 1 ? "end" : "middle", fontSize: "8", fill: "var(--dsw-alias-label-tertiary,inherit)", children: shown[i].label }, i))
    ] })
  ] });
}
function TrendChart({ data, range, hourlySameDay }) {
  const modelSeries = arr(data.modelSeries);
  const series = arr(data.series);
  const hourly = range === "today" || range === "yesterday" || hourlySameDay;
  const buckets = /* @__PURE__ */ new Map();
  const modelTotals = /* @__PURE__ */ new Map();
  if (hourly) {
    for (const row of modelSeries) {
      const hour = str(row.hour);
      const total = num(row.total) ?? 0;
      if (!hour || total <= 0) continue;
      const model = shortModelName(str(row.model) || "\u672A\u8BB0\u5F55\u6A21\u578B");
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + total);
      const bucket = buckets.get(hour) || { key: hour, byModel: /* @__PURE__ */ new Map() };
      bucket.byModel.set(model, (bucket.byModel.get(model) ?? 0) + total);
      buckets.set(hour, bucket);
    }
    if (!buckets.size) return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u6BCF\u5C0F\u65F6 Token", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u5F53\u524D\u670D\u52A1\u6682\u65E0\u5C0F\u65F6\u660E\u7EC6\uFF0C\u66F4\u65B0\u7535\u8111\u7F51\u5173\u540E\u5237\u65B0" }) });
  } else if (modelSeries.length) {
    for (const row of modelSeries) {
      const date = str(row.date);
      const total = num(row.total) ?? 0;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || total <= 0) continue;
      const model = shortModelName(str(row.model) || "\u5168\u90E8\u6A21\u578B");
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + total);
      const bucket = buckets.get(date) || { key: date, byModel: /* @__PURE__ */ new Map() };
      bucket.byModel.set(model, (bucket.byModel.get(model) ?? 0) + total);
      buckets.set(date, bucket);
    }
    if (buckets.size) {
      const keys = [...buckets.keys()].sort();
      const start = (/* @__PURE__ */ new Date(`${keys[0]}T00:00:00`)).getTime();
      const end = (/* @__PURE__ */ new Date(`${keys[keys.length - 1]}T00:00:00`)).getTime();
      for (let t = start; t <= end && buckets.size < 366; t += 864e5) {
        const d = new Date(t);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (!buckets.has(key)) buckets.set(key, { key, byModel: /* @__PURE__ */ new Map() });
      }
    }
  }
  if (!hourly && !buckets.size) {
    for (const row of series) {
      const date = str(row.date);
      if (!date) continue;
      buckets.set(date, { key: date, byModel: /* @__PURE__ */ new Map([["\u5168\u90E8\u6A21\u578B", num(row.total) ?? 0]]) });
    }
    if (!buckets.size) return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u6BCF\u65E5 Token", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6682\u65E0\u7528\u91CF\u8BB0\u5F55" }) });
    modelTotals.set("\u5168\u90E8\u6A21\u578B", [...buckets.values()].reduce((s, b) => s + (b.byModel.get("\u5168\u90E8\u6A21\u578B") ?? 0), 0));
  }
  const models = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const top = models.slice(0, 6);
  const rest = models.slice(6);
  const legend = rest.length ? [...top, `\u5176\u4ED6 ${rest.length} \u4E2A\u6A21\u578B`] : top;
  const ordered = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
  const max = Math.max(1, ...ordered.map((b) => [...b.byModel.values()].reduce((s, v) => s + v, 0)));
  const W = 320;
  const H = 150;
  const padT = 8;
  const padB = 16;
  const barW = Math.max(1, (W - 12) / Math.max(1, ordered.length));
  const yFor = (v) => padT + (1 - v / max) * (H - padT - padB);
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: hourly ? "\u6BCF\u5C0F\u65F6 Token" : "\u6BCF\u65E5 Token", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { display: "flex", gap: 12, flexWrap: "wrap", fontSize: 10, marginTop: 6 }, children: legend.map((label, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { style: { color: PALETTE[i % PALETTE.length] }, children: [
      "\u25A0 ",
      label
    ] }, label)) }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", height: "150", role: "img", "aria-label": hourly ? "\u6BCF\u5C0F\u65F6\u6309\u6A21\u578B\u5806\u53E0\u7684 Token \u8D8B\u52BF" : "\u6BCF\u65E5\u6309\u6A21\u578B\u5806\u53E0\u7684 Token \u8D8B\u52BF", children: [
      [0, 0.5, 1].map((f) => {
        const yy = padT + f * (H - padT - padB);
        return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("line", { x1: 6, x2: W - 6, y1: yy, y2: yy, stroke: "var(--dsw-alias-border-l1,rgba(128,128,128,.3))", strokeWidth: "0.7" }, f);
      }),
      ordered.map((bucket, i) => {
        let cum = 0;
        const rects = [];
        const parts = top.map((m) => [m, bucket.byModel.get(m) ?? 0]);
        if (rest.length) parts.push([`\u5176\u4ED6 ${rest.length} \u4E2A\u6A21\u578B`, rest.reduce((s, m) => s + (bucket.byModel.get(m) ?? 0), 0)]);
        parts.forEach(([model, value], mi) => {
          if (value <= 0) return;
          const y1 = yFor(cum + value);
          const y2 = yFor(cum);
          rects.push(/* @__PURE__ */ (0, import_jsx_runtime3.jsx)("rect", { x: 6 + i * barW, y: y1, width: Math.max(0.6, barW - 0.6), height: Math.max(0.5, y2 - y1), fill: PALETTE[mi % PALETTE.length], children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("title", { children: `${bucket.key} \xB7 ${model} \xB7 ${fmtCount(value)} Token` }) }, model));
          cum += value;
        });
        return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("g", { children: rects }, bucket.key);
      }),
      [0, Math.floor(ordered.length / 2), ordered.length - 1].filter((v, i, a) => a.indexOf(v) === i).map((i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("text", { x: 6 + i * barW, y: H - 4, textAnchor: i === 0 ? "start" : i === ordered.length - 1 ? "end" : "middle", fontSize: "8", fill: "var(--dsw-alias-label-tertiary,inherit)", children: hourly ? `${ordered[i].key.slice(11, 13)}:00` : ordered[i].key.slice(5).replace("-", "/") }, i))
    ] })
  ] });
}
function IndexCard({ data, busy, onAction }) {
  const progress = obj(data.progress ?? data.index);
  if (!Object.keys(progress).length) return null;
  const running = progress.running === true;
  const files = num(progress.completedFiles);
  const totalBytes = num(progress.totalBytes);
  const doneBytes = num(progress.doneBytes);
  const totalThreads = num(progress.totalThreads);
  const completedThreads = num(progress.completedThreads);
  const status = running ? "\u7EDF\u8BA1\u7D22\u5F15\u66F4\u65B0\u4E2D\u2026" : progress.cancelled === true ? "\u7EDF\u8BA1\u7D22\u5F15\u5DF2\u6682\u505C" : "\u7EDF\u8BA1\u7D22\u5F15";
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: status, children: [
    files != null ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      fmtInt(files),
      " \u4E2A\u6587\u4EF6 \xB7 ",
      fmtInt(doneBytes != null ? doneBytes / 1048576 : null),
      " / ",
      fmtInt(totalBytes != null ? totalBytes / 1048576 : null),
      " MB"
    ] }) : null,
    totalThreads != null && totalThreads > 0 && completedThreads != null ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      "\u4F1A\u8BDD ",
      fmtInt(completedThreads),
      "/",
      fmtInt(totalThreads),
      num(progress.items) != null ? ` \xB7 ${fmtInt(progress.items)} \u6BB5` : ""
    ] }) : null,
    str(progress.error) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", children: str(progress.error) }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, marginTop: 6 }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: busy || running, onClick: () => onAction("refresh"), children: "\u66F4\u65B0\u7EDF\u8BA1\u7D22\u5F15" }),
      running ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: busy, onClick: () => onAction("pause"), children: "\u6682\u505C\u7D22\u5F15" }) : null
    ] })
  ] });
}
function costLabel(cost) {
  const amounts = [];
  if (num(cost.usd) != null) amounts.push(fmtMoney(cost.usd));
  if (num(cost.cny) != null) amounts.push(`\xA5${num(cost.cny).toFixed(2)}`);
  const credits = num(cost.credits);
  const parts = [];
  if (amounts.length) parts.push(amounts.join(" + "));
  if (credits != null) parts.push(`${fmtInt(credits)} credits`);
  if ((num(cost.includedRecords) ?? 0) > 0) parts.push("\u8BA2\u9605\u5DF2\u5305\u542B");
  return parts.join(" + ") || "\u2014";
}
function CostDetail({ data, routeKey }) {
  const [expanded, setExpanded] = React3.useState(false);
  React3.useEffect(() => setExpanded(false), [routeKey]);
  if (!data) return null;
  const parts = [["\u975E\u7F13\u5B58\u8F93\u5165", num(data.inputUsd)], ["\u7F13\u5B58\u8F93\u5165", num(data.cachedUsd)], ["\u8F93\u51FA", num(data.outputUsd)]];
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: 6 }, children: [
    parts.some(([, v]) => v != null) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: parts.filter(([, v]) => v != null).map(([l, v]) => `${l} ${fmtMoney(v)}`).join(" \xB7 ") }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", style: { border: 0, paddingLeft: 0 }, "aria-expanded": expanded, onClick: () => setExpanded((v) => !v), children: expanded ? "\u6536\u8D77\u8BA1\u4EF7\u4F9D\u636E" : "\u8BA1\u4EF7\u4F9D\u636E\u4E0E\u5355\u4EF7" }),
    expanded ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 4 }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtInt(data.pricedSamples),
        " \u6761\u5DF2\u8BA1\u4EF7 \xB7 ",
        fmtInt(data.longContextSamples),
        " \u6761\u957F\u4E0A\u4E0B\u6587\u8D39\u7387 \xB7 ",
        fmtInt(data.unpricedTokens),
        " Token \u672A\u8BA1\u4EF7"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: str(data.basis) === "codex" ? "\u6309 Codex \u516C\u5E03\u8D39\u7387\u6298\u7B97\uFF1BFast\u3001\u7F13\u5B58\u53CA\u957F\u4E0A\u4E0B\u6587\u6309\u5BF9\u5E94\u89C4\u5219\u8BA1\u7B97\u3002" : "\u6309 API \u53C2\u8003\u4EF7\u4F30\u7B97\uFF1B\u672A\u8BA1\u5165\u5DE5\u5177\u8D39\u548C\u5730\u57DF\u52A0\u4EF7\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtInt(data.assumedStandardSamples),
        " \u6761\u7F3A\u7B49\u7EA7\u7684\u8BB0\u5F55\u6309 Standard \u4F30\u7B97\uFF1B\u53C2\u8003\u91D1\u989D\u4E0E\u8BA2\u9605\u5B9E\u9645\u6263\u8D39\u53E3\u5F84\u4E0D\u540C\u3002"
      ] }),
      arr(data.rates).map((rate, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        str(rate.model),
        " \u8F93\u5165 ",
        fmtMoney(rate.input),
        " / \u7F13\u5B58 ",
        fmtMoney(rate.cached),
        " / \u8F93\u51FA ",
        fmtMoney(rate.output),
        "\uFF08\u6BCF\u767E\u4E07\uFF09"
      ] }, `${str(rate.model)}-${i}`))
    ] }) : null
  ] });
}
var SOURCE_COLORS = {
  codex: PALETTE[0],
  pi: "#12a594",
  opencode: PALETTE[1],
  zcode: PALETTE[3],
  agy: PALETTE[5],
  claude: PALETTE[8],
  grok: PALETTE[4],
  hermes: PALETTE[9],
  deepseek: PALETTE[6],
  research: PALETTE[7]
};
function SourceUsageCard({ rows }) {
  const entries = rows.map((row, i) => {
    const source = str(row.source);
    return {
      source,
      label: str(row.label) || sourceLabel(source),
      total: num(obj(row.totals).total) ?? 0,
      missingDb: obj(row.coverage).available === false,
      // Codex 不计价：费用/credits 只作低调次级文本（costLabel 含 credits）。
      costText: source === "codex" ? "" : costLabel(obj(row.cost)),
      color: SOURCE_COLORS[source] ?? PALETTE[i % PALETTE.length]
    };
  });
  const grand = entries.reduce((sum, e) => sum + e.total, 0);
  const active = entries.filter((e) => e.total > 0).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
  const zero = entries.filter((e) => e.total <= 0);
  let acc = 0;
  const stops = active.map((e) => {
    const start = acc;
    acc += grand > 0 ? e.total / grand * 360 : 0;
    return `${e.color} ${start.toFixed(2)}deg ${acc.toFixed(2)}deg`;
  });
  const pctText = (total) => {
    if (grand <= 0) return "\u2014";
    const pct = total / grand * 100;
    return pct > 0 && pct < 0.05 ? "<0.1%" : fmtPercent1(pct);
  };
  const subText = (e) => [e.missingDb ? "\u672C\u673A\u5C1A\u672A\u53D1\u73B0\u6B64\u6765\u6E90\u7684\u7528\u91CF\u6570\u636E\u5E93" : "", e.costText !== "\u2014" ? e.costText : ""].filter(Boolean).join(" \xB7 ");
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u6765\u6E90\u7528\u91CF", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-src", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        "div",
        {
          className: "cmc-stat-donut",
          role: "img",
          "aria-label": `\u6765\u6E90\u7528\u91CF\u5706\u73AF\u56FE\uFF0C\u5171 ${fmtInt(grand)} Token`,
          style: grand > 0 ? { background: `conic-gradient(${stops.join(",")})` } : void 0,
          children: /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-donut-hole", children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-donut-num", title: fmtInt(grand), children: fmtCount(grand) }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-donut-label", children: "\u603B Token" })
          ] })
        }
      ),
      active.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("ul", { className: "cmc-stat-src-legend", children: active.map((e) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("li", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-src-line", children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-dot", "aria-hidden": "true", style: { background: e.color } }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-name", title: e.label, children: e.label }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-qty", children: fmtCount(e.total) }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-pct", children: pctText(e.total) })
        ] }),
        subText(e) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-src-sub", children: subText(e) }) : null
      ] }, e.source || e.label)) }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { flex: "1 1 auto", minWidth: 0 }, children: "\u5F53\u524D\u8303\u56F4\u5404\u6765\u6E90\u7528\u91CF\u5747\u4E3A 0" })
    ] }),
    zero.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("details", { className: "cmc-stat-src-zero", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("summary", { children: [
        "\u65E0\u7528\u91CF\u6765\u6E90\uFF08",
        zero.length,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-src-zero-list", children: zero.map((e) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-src-line", children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-name", style: { color: "var(--dsw-alias-label-tertiary,inherit)" }, title: e.label, children: e.label }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-src-qty", style: { color: "var(--dsw-alias-label-tertiary,inherit)" }, children: "0" })
        ] }),
        subText(e) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-src-sub", children: subText(e) }) : null
      ] }, e.source || e.label)) })
    ] }) : null
  ] });
}
function TokensSection({ data, source, range, hourlySameDay, routeKey }) {
  const totals = obj(data.totals);
  const coverage = obj(data.coverage);
  const cost = obj(data.cost);
  const failed = (Array.isArray(data.failedSources) ? data.failedSources : []).map(String);
  const staleSources = (Array.isArray(data.staleSources) ? data.staleSources : []).map(String);
  if (coverage.available === false) {
    return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "Token \u603B\u91CF", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u672C\u673A\u5C1A\u672A\u53D1\u73B0\u6B64\u6765\u6E90\u7684\u7528\u91CF\u6570\u636E\u5E93" }) });
  }
  const input = num(totals.input);
  const cached = num(totals.cached);
  const hitOk = input != null && cached != null && input > 0 && cached <= input;
  const sourceTotals = arr(data.sourceTotals);
  const tokenCoverage = obj(data.tokenCoverage);
  const pending = (num(tokenCoverage.samples) ?? 0) - (num(tokenCoverage.enriched) ?? 0);
  const activity = data.activity && typeof data.activity === "object" ? obj(data.activity) : null;
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
      Card,
      {
        title: "Token \u603B\u91CF",
        aside: data.refreshing === true ? "\u6B63\u5728\u5237\u65B0\u6700\u65B0\u7528\u91CF\u2026" : fmtClock(str(data.updatedAt)) || void 0,
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { alignItems: "flex-end", marginTop: 4 }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-hero-count", children: fmtCount(totals.total) }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: fmtInt(totals.records) === "\u2014" ? "" : `${fmtInt(totals.records)} \u6761\u8BB0\u5F55` })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { textAlign: "right", flex: "none" }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontSize: 24, fontWeight: 600, color: PALETTE[1] }, children: hitOk ? `${(cached / input * 100).toFixed(1)}%` : "\u2014" }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u7F13\u5B58\u547D\u4E2D\u7387" })
            ] })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u8F93\u5165", fmtCount(totals.input)], ["\u8F93\u51FA", fmtCount(totals.output)], ["\u7F13\u5B58\u8BFB\u53D6", fmtCount(totals.cached)], ["\u63A8\u7406\u8F93\u51FA", fmtCount(totals.reasoning)]] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: [
            "\u975E\u7F13\u5B58\u8F93\u5165 ",
            hitOk ? fmtCount((input ?? 0) - (cached ?? 0)) : "\u2014",
            " \xB7 \u7F13\u5B58\u5199\u5165 ",
            fmtCount(totals.cacheWrite)
          ] }),
          input != null && cached != null && cached > input ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", children: "\u65E5\u5FD7\u7F13\u5B58\u8BA1\u6570\u5927\u4E8E\u8F93\u5165\uFF0C\u5F53\u524D\u65E0\u6CD5\u8BA1\u7B97\u547D\u4E2D\u7387" }) : null,
          coverage.stale === true ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u8BE5\u6765\u6E90\u7528\u91CF\u5FEB\u7167\u5DF2\u8FC7\u671F\uFF0C\u663E\u793A\u5DF2\u6709\u8BB0\u5F55" }) : null
        ]
      }
    ),
    failed.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-error", children: [
      "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6 ",
      failed.map(sourceLabel).join("\u3001")
    ] }) : null,
    staleSources.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      "\u5FEB\u7167\u5DF2\u8FC7\u671F\uFF1A",
      staleSources.map(sourceLabel).join("\u3001")
    ] }) : null,
    pending > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      fmtCount(pending),
      " \u6761\u8BB0\u5F55\u5F85\u8865\u5145\u6A21\u578B\u7EF4\u5EA6"
    ] }) : null,
    arr(data.series).length || arr(data.modelSeries).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(TrendChart, { data, range, hourlySameDay }) : null,
    sourceTotals.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(SourceUsageCard, { rows: sourceTotals }) : source === "codex" ? null : /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: source === "hermes" || source === "deepseek" || source === "opencode" ? "\u8D39\u7528\u4E0E\u8BA1\u8D39\u72B6\u6001" : "\u53C2\u8003\u91D1\u989D", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontSize: 26, fontWeight: 600, marginTop: 6 }, children: costLabel(cost) }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 4 }, children: [
        num(cost.actualUsd) != null ? `\u539F\u751F\u62A5\u544A ${fmtMoney(cost.actualUsd)}` : "",
        num(cost.estimatedUsd) != null ? `\u53C2\u8003\u4F30\u7B97 ${fmtMoney(cost.estimatedUsd)}` : "",
        (num(cost.peakCredits) ?? 0) > 0 ? `\u5CF0\u65F6 ${fmtInt(cost.peakCredits)} credits` : "",
        (num(cost.offPeakCredits) ?? 0) > 0 ? `\u8C37\u65F6 ${fmtInt(cost.offPeakCredits)} credits` : "",
        (num(cost.unpricedRecords) ?? 0) > 0 ? `${fmtInt(cost.unpricedRecords)} \u6761\u672A\u8BA1\u4EF7` : "",
        (num(cost.partialRecords) ?? 0) > 0 ? `${fmtInt(cost.partialRecords)} \u6761\u8D39\u7528\u4E0D\u5B8C\u6574` : ""
      ].filter(Boolean).join(" \xB7 ") }),
      str(cost.priceDate) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u4EF7\u683C\u6838\u9A8C ",
        str(cost.priceDate)
      ] }) : null,
      source === "opencode" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "OpenCode \u672C\u5730\u8BB0\u5F55\u91D1\u989D" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(CostDetail, { data: data.costDetail && typeof data.costDetail === "object" ? obj(data.costDetail) : null, routeKey })
    ] }),
    arr(data.dimensions).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u5206\u7EC4\u660E\u7EC6", children: [
      arr(data.dimensions).map((row, index) => {
        const pendingDim = row.pending === true;
        const dimRate = num(row.cacheHitRate);
        return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
          index > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere", fontWeight: 600 }, children: pendingDim ? "\u5F85\u56DE\u586B" : shortModelName(str(row.model) || "\u2014") }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("b", { style: { fontVariantNumeric: "tabular-nums" }, children: [
              fmtCount(row.total),
              " Token"
            ] })
          ] }),
          pendingDim ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6A21\u578B\u4E0E\u670D\u52A1\u7B49\u7EA7\u5F85\u56DE\u586B" }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
            [tierLabel(str(row.tier))].filter(Boolean).length && str(row.tier) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: tierLabel(str(row.tier)) }) : null,
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: [`\u8F93\u5165 ${fmtCount(row.input)}`, `\u8F93\u51FA ${fmtCount(row.output)}`, `\u7F13\u5B58 ${fmtCount(row.cached)}`].join(" \xB7 ") }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: `${dimRate != null ? `\u547D\u4E2D ${(dimRate * 100).toFixed(1)}% \xB7 ` : ""}${fmtInt(row.samples)} \u6761` })
          ] })
        ] }, `${str(row.model)}-${str(row.tier)}-${index}`);
      }),
      data.dimensionsTruncated === true ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: "\u663E\u793A\u7528\u91CF\u6700\u9AD8\u7684 100 \u7EC4\uFF0C\u53EF\u7EE7\u7EED\u7B5B\u9009\u3002" }) : null
    ] }) : null,
    activity && (num(activity.minutes) != null || num(activity.toolCalls) != null) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u65E5\u5FD7\u6D3B\u52A8", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u6D3B\u8DC3\u5206\u949F", fmtInt(activity.minutes)], ["\u5DE5\u5177\u8C03\u7528", fmtInt(activity.toolCalls)], ["\u4F1A\u8BDD", fmtInt(activity.sessions)], ["\u6D3B\u8DC3\u65E5\u671F", fmtInt(activity.days)]] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: "\u6D3B\u8DC3\u5206\u949F\u6309\u65E5\u5FD7\u4E8B\u4EF6\u4F30\u7B97" })
    ] }) : null,
    source === "hermes" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "Hermes \u4F1A\u8BDD\u7D2F\u8BA1\u91CF\u6309\u6700\u8FD1\u8BA1\u91CF\u65E5\u671F\u5F52\u6863\uFF0C\u65F6\u95F4\u6BB5\u4E0D\u62C6\u5206\u4F1A\u8BDD\u5185\u90E8\u8C03\u7528\u3002" }) : null,
    (num(coverage.activityOnlySessions) ?? 0) > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      fmtInt(coverage.activityOnlySessions),
      " \u4E2A\u4F1A\u8BDD\u53EA\u6709\u6D3B\u52A8\u8BB0\u5F55\uFF0C\u672A\u8BA1\u5165 Token\u3002"
    ] }) : null,
    (num(coverage.skippedFiles) ?? 0) > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      fmtInt(coverage.skippedFiles),
      " \u4E2A\u6587\u4EF6\u6216\u4E0D\u5B8C\u6574\u8BB0\u5F55\u672A\u5B8C\u5168\u8BFB\u53D6\u3002"
    ] }) : null
  ] });
}
function requestMoney(row) {
  const cost = obj(row.cost);
  if (!Object.keys(cost).length) return "\u2014";
  if (str(cost.basis) === "subscription_included") return "\u5957\u9910\u5185";
  if (cost.free === true) return "\u514D\u8D39";
  const value = num(cost.usd);
  if (value == null) return "\u2014";
  if (value === 0) return "\u514D\u8D39";
  return "$" + value.toFixed(value < 0.01 ? 6 : 4);
}
function requestCostBasis(row) {
  const cost = obj(row.cost);
  if (cost.free === true) return "\u8D39\u7528\uFF1A\u4F9B\u5E94\u5546\u6807\u6CE8\u514D\u8D39";
  switch (str(cost.basis)) {
    case "subscription_included":
      return "\u8D39\u7528\uFF1A\u5957\u9910\u5185\u8BA1\u91CF";
    case "provider_reported":
    case "reported":
      return "\u8D39\u7528\uFF1A\u4F9B\u5E94\u5546\u62A5\u544A\u7684\u5B9E\u62A5\u91D1\u989D";
    case "native":
      return "\u8D39\u7528\uFF1AHarness \u539F\u751F\u91D1\u989D";
    case "native_estimate":
      return "\u8D39\u7528\uFF1AHarness \u63D0\u4F9B\u7684\u91D1\u989D\u4F30\u7B97";
    case "reference":
      return "\u8D39\u7528\uFF1A\u6309\u6A21\u578B\u53C2\u8003\u5355\u4EF7\u6298\u7B97";
    case "official_reference":
      return "\u8D39\u7528\uFF1A\u6309\u5B98\u65B9\u53C2\u8003\u5355\u4EF7\u6298\u7B97";
    default:
      return num(cost.usd) != null ? "\u8D39\u7528\uFF1A\u6309\u53C2\u8003\u5355\u4EF7\u4F30\u7B97" : "\u8D39\u7528\uFF1A\u672A\u8BA1\u4EF7";
  }
}
function requestDurationLabel(row) {
  switch (str(row.timingBasis)) {
    case "visible-text-estimate":
      return "\u53EF\u89C1\u6587\u672C\u8F93\u51FA\u65F6\u957F";
    case "model-output-estimate":
      return "\u6A21\u578B\u8F93\u51FA\u65F6\u957F\uFF08\u542B\u63A8\u7406\uFF09";
    case "native-recorded":
      return "\u8BB0\u5F55\u8017\u65F6";
    case "request-observed":
      return "\u5B8C\u6574\u54CD\u5E94\u8017\u65F6";
    case "not-recorded":
      return "";
    default:
      return "\u5B8C\u6574\u54CD\u5E94\u8017\u65F6";
  }
}
function requestTiming(row) {
  switch (str(row.timingBasis)) {
    case "visible-text-estimate":
      return "Token \u6570\u6309 o200k_base \u5BF9\u53EF\u89C1\u6587\u672C\u7F16\u7801\u4F30\u7B97\uFF1B\u65F6\u957F\u7D2F\u8BA1\u5BF9\u5E94\u8F93\u51FA\u7247\u6BB5";
    case "model-output-estimate":
      return "\u8F93\u51FA Token \u6570\u6765\u81EA\u54CD\u5E94\u8BB0\u5F55\u5E76\u542B\u63A8\u7406\uFF1B\u65F6\u957F\u7D2F\u8BA1\u6A21\u578B\u8F93\u51FA\u7247\u6BB5";
    case "native-recorded":
      return "\u539F\u751F\u8BB0\u5F55";
    case "request-observed":
      return "\u7F51\u5173\u4ECE\u53D1\u9001\u8BF7\u6C42\u8BA1\u65F6\u5230\u5B8C\u6574\u54CD\u5E94";
    case "not-recorded":
      return "\u6765\u6E90\u8BB0\u5F55\u672A\u5305\u542B\u8BA1\u65F6";
    default:
      return "\u8F93\u51FA Token \u6570\u9664\u4EE5\u5B8C\u6574\u54CD\u5E94\u8017\u65F6";
  }
}
function requestSpeedUnavailable(row) {
  if (str(row.speedUnavailableReason)) return str(row.speedUnavailableReason);
  const hasTokens = num(row.speedTokens) != null || num(row.outputTokens) != null;
  const hasDuration = num(row.durationMs) != null;
  if (!hasTokens && !hasDuration) return "\u6765\u6E90\u8BB0\u5F55\u672A\u63D0\u4F9B\u8F93\u51FA Token \u6570\u548C\u8017\u65F6";
  if (!hasTokens) return "\u6765\u6E90\u8BB0\u5F55\u672A\u63D0\u4F9B\u8F93\u51FA Token \u6570";
  return str(row.timingUnavailableReason) || "\u6765\u6E90\u8BB0\u5F55\u672A\u63D0\u4F9B\u8017\u65F6";
}
function purposeLabel(v) {
  return v === "warmup" ? "\u9884\u70ED" : v === "test" ? "\u6D4B\u8BD5" : v === "compact" ? "\u538B\u7F29" : v === "branch-summary" ? "\u5206\u652F\u6458\u8981" : "";
}
var RETENTION_DEFAULT_DAYS = 30;
var SUBAGENT_RETENTION_DEFAULT_DAYS = 7;
var RETENTION_MIN_DAYS = 1;
var RETENTION_MAX_DAYS = 3650;
function parseRetentionDays(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(n) && n >= RETENTION_MIN_DAYS && n <= RETENTION_MAX_DAYS ? n : null;
}
function RetentionSetting({ api, path, label, defaultDays, hint, savedMessage }) {
  const [draft, setDraft] = React3.useState(String(defaultDays));
  const [saving, setSaving] = React3.useState(false);
  const [error, setError] = React3.useState("");
  const [notice, setNotice] = React3.useState("");
  const editedRef = React3.useRef(false);
  const apiRef = React3.useRef(api);
  apiRef.current = api;
  const parsed = parseRetentionDays(draft);
  const invalid = parsed === null;
  React3.useEffect(() => {
    let cancelled = false;
    apiRef.current("GET", path).then((payload) => {
      if (cancelled) return;
      const serverDays = parseRetentionDays(obj(payload).days);
      if (serverDays == null) {
        setError(`${label}\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6`);
        return;
      }
      if (!editedRef.current) setDraft(String(serverDays));
    }).catch((e) => {
      if (!cancelled) setError(errorText(e));
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const save = async () => {
    if (saving) return;
    const next = parseRetentionDays(draft);
    if (next == null) {
      setError(`\u8BF7\u8F93\u5165 ${RETENTION_MIN_DAYS} \u81F3 ${RETENTION_MAX_DAYS} \u7684\u6574\u6570\u5929\u6570`);
      setNotice("");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payload = await apiRef.current("POST", path, { days: next });
      const saved = parseRetentionDays(obj(payload).days) ?? next;
      editedRef.current = false;
      setDraft(String(saved));
      setNotice(savedMessage(saved));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 4 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "cmc-stat-field", style: { flex: "0 1 150px" }, children: [
        label,
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { type: "number", inputMode: "numeric", "aria-label": label, min: RETENTION_MIN_DAYS, max: RETENTION_MAX_DAYS, step: 1, value: draft, disabled: saving, onChange: (e) => {
          editedRef.current = true;
          setDraft(e.target.value);
          setNotice("");
        }, onKeyDown: (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void save();
          }
        } })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: saving || invalid, onClick: () => void save(), children: saving ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: hint }),
    invalid ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", role: "alert", children: "\u8BF7\u8F93\u5165 1 \u81F3 3650 \u7684\u6574\u6570\u5929\u6570" }) : error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", role: "alert", children: error }) : null,
    notice ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-ok", role: "status", children: notice }) : null
  ] });
}
function RequestCard({ row }) {
  const [expanded, setExpanded] = React3.useState(false);
  const time = fmtTimeFullMs(msOf(row.time, false));
  const cost = obj(row.cost);
  const meta = [row.source !== "codex" && row.cost ? requestMoney(row) : "", providerLabel(row), time === "\u2014" ? "" : time, sourceLabel(str(row.source)), purposeLabel(str(row.purpose))].filter(Boolean).join(" \xB7 ");
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("section", { className: "cmc-stat-card cmc-stat-request", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", "aria-expanded": expanded, onClick: () => setExpanded((v) => !v), style: { display: "block", width: "100%", textAlign: "left", border: 0, background: "transparent", color: "inherit", padding: 0, cursor: "pointer" }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { alignItems: "flex-start" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { flexWrap: "wrap" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: shortModelName(str(row.model) || "\u2014") }),
            str(row.effort) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-tag", children: effortLabel(str(row.effort)) }) : null,
            str(row.tier) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-tag", children: tierLabel(str(row.tier)) }) : null,
            str(row.protocol) && str(row.protocol) !== "all" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-tag", children: str(row.protocol) }) : null
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { fontSize: 11 }, children: meta })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { "aria-hidden": "true", style: { color: "var(--dsw-alias-label-tertiary,inherit)", flex: "none" }, children: expanded ? "\u25B4" : "\u25BE" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 8, marginTop: 8 }, children: [["Token", fmtCount(row.totalTokens)], ["Token/s", num(row.averageTPS) != null ? num(row.averageTPS).toFixed(1) : "\u2014"], ["\u7F13\u5B58\u547D\u4E2D", cacheHitRate(row.inputTokens, row.cachedTokens)]].map(([l, v]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { minWidth: 0 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-metric-label", children: l }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontWeight: 600, fontVariantNumeric: "tabular-nums" }, children: v })
      ] }, l)) })
    ] }),
    row.failed === true ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-error", style: { marginTop: 6 }, children: [
      "\u8BF7\u6C42\u5931\u8D25",
      str(row.errorCode) ? ` \xB7 ${str(row.errorCode)}` : ""
    ] }) : null,
    str(row.kind) === "aggregate" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      "\u6C47\u603B ",
      fmtInt(row.requestCount),
      " \u6B21"
    ] }) : null,
    expanded ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: 8, display: "flex", flexDirection: "column", gap: 3 }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { overflowWrap: "anywhere" }, children: [
        str(row.model),
        " \xB7 ",
        row.status != null ? "\u72B6\u6001 " + row.status : row.failed === true ? "\u5931\u8D25" : "\u72B6\u6001\u672A\u8BB0\u5F55"
      ] }),
      str(row.resource) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u8D44\u6E90 ",
        row.resource
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "Token \u603B\u91CF ",
        fmtInt(row.totalTokens)
      ] }),
      num(row.durationMs) != null ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        requestDurationLabel(row),
        " ",
        fmtSeconds(row.durationMs)
      ] }) : null,
      num(row.averageTPS) == null ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u901F\u5EA6\u65E0\u6CD5\u8BA1\u7B97\uFF1A",
        requestSpeedUnavailable(row)
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u8F93\u5165 ",
        fmtInt(row.inputTokens),
        " \xB7 \u8F93\u51FA ",
        fmtInt(row.outputTokens)
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u7F13\u5B58\u8BFB\u53D6 ",
        fmtInt(row.cachedTokens),
        " \xB7 \u5199\u5165 ",
        fmtInt(row.cacheWriteTokens)
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u63A8\u7406 ",
        fmtInt(row.reasoningTokens)
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u9996\u5B57 ",
        fmtSeconds(row.firstTextMs),
        " \xB7 \u9996\u8F93\u51FA ",
        fmtSeconds(row.firstOutputMs),
        " \xB7 \u9996\u5B57\u8282 ",
        fmtSeconds(row.firstByteMs)
      ] }),
      num(row.afterFirstOutputMs) != null ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u9996\u8F93\u51FA\u540E ",
        fmtSeconds(row.afterFirstOutputMs)
      ] }) : null,
      str(row.id) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u8BB0\u5F55 ID ",
        str(row.id)
      ] }) : null,
      str(row.requestedTier) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u8BF7\u6C42\u670D\u52A1\u6863\u4F4D ",
        tierLabel(str(row.requestedTier))
      ] }) : null,
      row.source !== "codex" && row.cost ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: requestCostBasis(row) }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u901F\u5EA6\u53E3\u5F84\uFF1A",
        requestTiming(row)
      ] }),
      str(row.sessionId) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", style: { overflowWrap: "anywhere" }, children: [
        "\u4F1A\u8BDD ",
        str(row.sessionId)
      ] }) : null,
      row.source !== "codex" && Object.keys(cost).length && str(cost.window) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u8BA1\u8D39\u7A97\u53E3 ",
        str(cost.window)
      ] }) : null
    ] }) : null
  ] });
}
function speedSummaries(groups, native) {
  const map = /* @__PURE__ */ new Map();
  const sessionIds = /* @__PURE__ */ new Map();
  for (const row of groups) {
    const key = `${str(row.model)}\0${str(row.provider)}`;
    const prev = map.get(key);
    const ids = sessionIds.get(key) || /* @__PURE__ */ new Set();
    for (const s of arr(row.sessions)) if (str(s.id)) ids.add(str(s.id));
    sessionIds.set(key, ids);
    const samples = (prev?.samples ?? 0) + (num(row.samples) ?? 0);
    const outputTokens = (prev?.outputTokens ?? 0) + (num(row.outputTokens) ?? 0);
    const durationMs = (prev?.durationMs ?? 0) + (num(row.durationMs) ?? 0);
    map.set(key, {
      model: str(row.model),
      provider: str(row.provider),
      providerName: str(row.providerName),
      samples,
      sessions: ids.size || (prev?.sessions ?? 0) + (num(row.sessionCount) ?? 0),
      outputTokens,
      durationMs,
      averageTPS: durationMs > 0 ? outputTokens / durationMs * 1e3 : null
    });
  }
  void native;
  return [...map.values()].sort((a, b) => (b.averageTPS ?? -1) - (a.averageTPS ?? -1));
}
function speedGroupLabel(row) {
  const parts = [shortModelName(str(row.model) || "\u2014"), str(row.tier) ? tierLabel(str(row.tier)) : "", str(row.effort), str(row.phase) === "commentary" ? "\u8FDB\u5EA6\u8BF4\u660E" : str(row.phase) === "final_answer" ? "\u6700\u7EC8\u56DE\u590D" : ""];
  return parts.filter(Boolean).join(" \xB7 ");
}
function SpeedSection({ data }) {
  const native = str(data.source) === "native";
  const totals = obj(data.totals);
  const coverage = obj(data.coverage);
  const progress = obj(data.progress);
  const groups = arr(data.groups);
  const summaries = React3.useMemo(() => speedSummaries(groups, native), [groups, native]);
  const [open, setOpen] = React3.useState({});
  const [visible, setVisible] = React3.useState({});
  const sessionCount = new Set(groups.flatMap((g) => arr(g.sessions).map((s) => str(s.id)).filter(Boolean))).size;
  const indexing = progress.running === true && (num(progress.totalThreads) ?? 0) > 0 ? `\u7D22\u5F15 ${fmtInt(progress.completedThreads)}/${fmtInt(progress.totalThreads)}${num(progress.items) != null ? ` \xB7 ${fmtInt(progress.items)} \u6BB5` : ""}` : progress.running === true ? "\u6B63\u5728\u68C0\u67E5\u8BB0\u5F55\u2026" : void 0;
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: native ? "\u53EF\u89C1\u56DE\u590D\u901F\u5EA6" : "\u8BF7\u6C42\u8F93\u51FA\u901F\u5EA6", aside: indexing, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { alignItems: "flex-end", marginTop: 4 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontSize: 28, fontWeight: 600, lineHeight: 1.2 }, children: fmtRate(totals.averageTPS) }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: native ? "\u53EF\u89C1\u56DE\u590D\u5E73\u5747\u901F\u5EA6" : "\u8BF7\u6C42\u5E73\u5747\u901F\u7387" })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { textAlign: "right", flex: "none" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontSize: 18, fontWeight: 600 }, children: fmtRate(totals.p50TPS) }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u901F\u5EA6 P50" })
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [
        ["\u6709\u6548\u8BA1\u91CF", fmtInt(totals.samples)],
        native ? ["\u4F1A\u8BDD", sessionCount > 0 ? String(sessionCount) : "\u2014"] : ["\u9996\u5B57\u7B49\u5F85 P50", fmtDurationMs(totals.p50FirstTextMs)],
        ["\u8017\u65F6 P50", fmtDurationMs(totals.p50DurationMs)]
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: native ? "\u6309\u6A21\u578B\u3001\u601D\u8003\u5F3A\u5EA6\u548C\u56DE\u590D\u7C7B\u578B\u5206\u7EC4\u3002\u53EF\u89C1\u6587\u672C Token \u4F30\u7B97 \xF7 \u6574\u6BB5\u56DE\u590D\u8017\u65F6\uFF1BFast \u6765\u81EA\u4F1A\u8BDD\u8BB0\u5F55\u3002" : "\u8F93\u51FA Token\uFF08\u542B\u63A8\u7406\uFF09\xF7 \u8BF7\u6C42\u603B\u8017\u65F6\uFF0C\u5305\u542B\u7B49\u5F85\u4E0E\u601D\u8003\u3002\u9996\u5B57\u7B49\u5F85\u4EE5\u6B63\u6587\u9996\u4E2A\u589E\u91CF\u4E3A\u51C6\uFF1BFast \u6309\u4E0A\u6E38\u8FD4\u56DE\u7B49\u7EA7\u8BB0\u5F55\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtInt(coverage.failed),
        " \u6B21\u5931\u8D25 \xB7 ",
        fmtInt(coverage.unmeasured),
        " \u6761\u7F3A\u5C11\u6709\u6548\u7528\u91CF\u6216\u65F6\u95F4"
      ] }),
      !native ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtInt(coverage.excludedTests),
        " \u6B21\u6A21\u578B\u6D4B\u8BD5\u3001",
        fmtInt(coverage.excludedCompact),
        " \u6B21\u538B\u7F29\u8BF7\u6C42\u672A\u8BA1\u5165"
      ] }) : null,
      str(progress.error) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", children: str(progress.error) }) : null
    ] }),
    !groups.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: coverage.available === false ? "\u672C\u673A\u5C1A\u672A\u53D1\u73B0\u5B8C\u6574\u6D41\u5F0F\u56DE\u590D\u5386\u53F2" : "\u5F53\u524D\u8303\u56F4\u6682\u65E0\u5B8C\u6574\u901F\u5EA6\u8BA1\u91CF" }) }) : null,
    summaries.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u5404\u6A21\u578B TPS", aside: "\u8F93\u51FA Token \xF7 \u8017\u65F6", children: summaries.map((m, i) => {
      const provider = m.providerName || m.provider;
      return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
        i > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { alignItems: "flex-start" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: shortModelName(m.model || "\u2014") }),
            provider ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: provider }) : null
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontSize: 20, fontWeight: 600, flex: "none" }, children: fmtRate(m.averageTPS) })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
          fmtInt(m.samples),
          " \u6761\u8BA1\u91CF",
          native && m.sessions > 0 ? ` \xB7 ${m.sessions} \u4E2A\u4F1A\u8BDD` : "",
          " \xB7 \u8F93\u51FA ",
          fmtCount(m.outputTokens),
          " Token"
        ] })
      ] }, `${m.model}-${m.provider}-${i}`);
    }) }) : null,
    groups.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u5206\u7EC4\u660E\u7EC6", aside: `${groups.length} \u7EC4`, children: groups.map((group, i) => {
      const key = `${str(group.model)}|${str(group.provider)}|${str(group.tier)}|${str(group.effort)}|${str(group.phase)}|${i}`;
      const expanded = native && open[key] === true;
      const showCount = visible[key] ?? 30;
      const sessions = arr(group.sessions);
      const provider = str(group.providerName) || str(group.provider);
      return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
        i > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", "aria-expanded": native ? expanded : void 0, onClick: native ? () => setOpen((p) => ({ ...p, [key]: !p[key] })) : void 0, style: { display: "block", width: "100%", textAlign: "left", border: 0, background: "transparent", color: "inherit", padding: 0, cursor: native ? "pointer" : "default" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "1 1 auto", minWidth: 0, fontWeight: 600, overflowWrap: "anywhere" }, children: speedGroupLabel(group) }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("b", { style: { flex: "none", fontVariantNumeric: "tabular-nums" }, children: fmtRate(group.averageTPS) })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
            fmtInt(group.samples),
            " \u6761\u8BA1\u91CF",
            native ? ` \xB7 ${fmtInt(group.sessionCount)} \u4E2A\u4F1A\u8BDD \xB7 ${expanded ? "\u6536\u8D77" : "\u5C55\u5F00"}` : provider ? ` \xB7 ${provider}` : ""
          ] }),
          !native ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
            "P50 ",
            fmtRate(group.p50TPS),
            " \xB7 \u9996\u5B57\u7B49\u5F85 ",
            fmtDurationMs(group.p50FirstTextMs),
            " \xB7 \u8017\u65F6 P95 ",
            fmtDurationMs(group.p95DurationMs)
          ] }) : null
        ] }),
        expanded ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: 6, display: "flex", flexDirection: "column", gap: 8 }, children: [
          sessions.slice(0, showCount).map((s, si) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { overflowWrap: "anywhere" }, children: str(s.title) || `\u4F1A\u8BDD ${str(s.id).slice(0, 8)}` }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
              "\u5E73\u5747 ",
              fmtRate(s.averageTPS),
              " \xB7 P50 ",
              fmtRate(s.p50TPS)
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
              fmtInt(s.samples),
              " \u6BB5 \xB7 ",
              fmtCount(s.outputTokens),
              " \u53EF\u89C1 Token \xB7 ",
              fmtTimeMs(msOf(s.lastAt, true))
            ] })
          ] }, `${str(s.id)}-${si}`)),
          showCount < sessions.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", className: "cmc-stat-btn", onClick: () => setVisible((p) => ({ ...p, [key]: showCount + 30 })), children: [
            "\u663E\u793A\u66F4\u591A\u4F1A\u8BDD\uFF08",
            sessions.length - showCount,
            "\uFF09"
          ] }) : null
        ] }) : null
      ] }, key);
    }) }) : null,
    !native && arr(data.recent).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u6700\u8FD1\u5B8C\u6210\u8BF7\u6C42", children: arr(data.recent).map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
      i > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: speedGroupLabel(row) }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtTimeMs(msOf(row.timestamp, true)),
        " \xB7 ",
        fmtInt(row.outputTokens),
        " \u8F93\u51FA Token"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        fmtRate(row.endToEndTPS),
        " \xB7 \u8017\u65F6 ",
        fmtDurationMs(row.durationMs),
        " \xB7 \u9996\u5B57\u7B49\u5F85 ",
        fmtDurationMs(row.firstTextMs)
      ] })
    ] }, i)) }) : null
  ] });
}
function ActivityHeatmap({ data }) {
  const ref = React3.useRef(null);
  const calendar = arr(data.calendar);
  const values = new Map(calendar.map((r) => [str(r.date), num(r.total) ?? 0]));
  const max = Math.max(1, ...values.values());
  const untilMs = msOf(data.until, false) ?? Date.now();
  const endDate = new Date(untilMs);
  endDate.setHours(0, 0, 0, 0);
  const first = new Date(endDate.getFullYear(), 0, 1);
  const shift = (first.getDay() + 6) % 7;
  first.setDate(first.getDate() - shift);
  const days = [];
  for (let t = first.getTime(); t <= endDate.getTime(); t += 864e5) {
    const d = new Date(t);
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  React3.useEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [calendar.length]);
  if (!calendar.length) return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u4ECA\u5E74\u6682\u65E0 Token \u6D3B\u52A8\u8BB0\u5F55" });
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { ref, style: { overflowX: "auto", maxWidth: "100%" }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-heat", children: days.map((day) => {
      const total = values.get(day) ?? 0;
      const level = total === 0 ? 0 : Math.min(1, 0.2 + Math.ceil(total / max * 4) * 0.2);
      return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("i", { title: `${day} \xB7 ${fmtCount(total)} Token`, style: total > 0 ? { background: `color-mix(in srgb,var(--dsw-alias-state-info-primary,#2563eb) ${Math.round(level * 100)}%,transparent)` } : void 0 }, day);
    }) }) }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 4 }, children: "\u6BCF\u5217\u4E00\u5468 \xB7 \u60AC\u505C\u67E5\u770B\u6BCF\u65E5\u7528\u91CF" })
  ] });
}
function ActivitySection({ data, view }) {
  const totals = obj(data.totals);
  const scope = obj(data.scope);
  const series = arr(data.series);
  const pointsFor = (fields) => series.map((r) => ({ label: str(r.date).slice(5).replace("-", "/"), values: fields.map((f) => num(r[f])) }));
  const failed = (Array.isArray(data.failedSources) ? data.failedSources : []).map(String);
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
    view === "activity" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u4ECA\u5E74 Token \u6D3B\u52A8", children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { marginTop: 8 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(ActivityHeatmap, { data }) }),
        arr(data.sourceTotals).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 8 }, children: arr(data.sourceTotals).map((r) => `${sourceLabel(str(r.source))} ${fmtCount(r.total)}`).join(" \xB7 ") }) : null,
        failed.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-error", children: [
          "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6 ",
          failed.map(sourceLabel).join("\u3001")
        ] }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "Codex \u65E5\u5FD7\u6D3B\u52A8", children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u4F30\u7B97\u6D3B\u8DC3\u5206\u949F", fmtInt(totals.activeMinutes)], ["\u6D3B\u8DC3\u65E5\u671F", fmtInt(totals.activeDays)], ["\u53D1\u751F\u8FC7\u6D3B\u52A8\u7684\u4F1A\u8BDD", fmtInt(totals.activeSessions)]] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: str(data.activityDefinition) || "\u542B\u65E5\u5FD7\u4E8B\u4EF6\u7684\u5206\u949F\u6570\uFF0C\u7528\u4E8E\u4F30\u7B97\u8BB0\u5F55\u6D3B\u52A8\u3002" }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(LineChart, { points: pointsFor(["activeMinutes"]).slice(-14), labels: ["\u6D3B\u8DC3\u5206\u949F"] })
      ] })
    ] }) : view === "sessions" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "Codex \u4F1A\u8BDD", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u65B0\u5EFA\u4F1A\u8BDD", fmtInt(totals.newSessions)], ["\u53D1\u751F\u8FC7\u6D3B\u52A8\u7684\u4F1A\u8BDD", fmtInt(totals.activeSessions)], ["\u672C\u673A\u7D22\u5F15\u4F1A\u8BDD", fmtInt(scope.sessions)]] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(LineChart, { points: pointsFor(["newSessions", "activeSessions"]), labels: ["\u65B0\u5EFA", "\u6D3B\u8DC3"] })
    ] }) : view === "skills" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "Skills \u8BFB\u53D6", children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u8BFB\u53D6\u8BF7\u6C42", fmtInt(obj(data.skills).totals?.reads)], ["\u6D89\u53CA\u6280\u80FD", fmtInt(obj(data.skills).totals?.skills)], ["\u6D89\u53CA\u4F1A\u8BDD", fmtInt(obj(data.skills).totals?.sessions)]] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: str(obj(data.skills).definition) || "\u7EDF\u8BA1\u53EF\u8BC6\u522B\u7684 SKILL.md \u8BFB\u53D6\u8BF7\u6C42" }),
        (num(obj(data.skills).coverage?.completed) ?? 0) < (num(obj(data.skills).coverage?.files) ?? 0) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u5386\u53F2\u6280\u80FD\u8BB0\u5F55\u6B63\u5728\u8865\u5145" }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u6280\u80FD\u660E\u7EC6", children: [
        !arr(obj(data.skills).ranking).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u5F53\u524D\u8303\u56F4\u6682\u65E0\u53EF\u8BC6\u522B\u7684\u6280\u80FD\u8BFB\u53D6" }) : null,
        arr(obj(data.skills).ranking).map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: i > 0 ? 8 : 0 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: str(row.name) }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
            fmtInt(row.reads),
            " \u6B21\u8BFB\u53D6 \xB7 ",
            fmtInt(row.sessions),
            " \u4E2A\u4F1A\u8BDD \xB7 ",
            fmtTimeMs(msOf(row.lastRead, false))
          ] })
        ] }, `${str(row.name)}-${i}`))
      ] }),
      arr(obj(data.skills).recent).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Card, { title: "\u6700\u8FD1\u8BFB\u53D6", children: arr(obj(data.skills).recent).map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
        i > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { overflowWrap: "anywhere" }, children: str(row.name) }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
          fmtTimeMs(msOf(row.time, false)),
          " \xB7 \u4F1A\u8BDD ",
          str(row.session).slice(0, 8)
        ] })
      ] }, i)) }) : null
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: view === "tools" ? "Codex \u5DE5\u5177\u8C03\u7528" : "Codex \u8BFB\u5199\u4E0E\u6267\u884C", children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u8BFB\u53D6 / \u68C0\u7D22", fmtInt(totals.reads)], ["\u5199\u5165 / \u7F16\u8F91", fmtInt(totals.writes)], ["\u6267\u884C\u8C03\u7528", fmtInt(totals.commands)], ["\u5176\u4ED6", fmtInt(totals.other)]] }),
        view === "changes" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(LineChart, { points: pointsFor(["reads", "writes", "commands", "other"]), labels: ["\u8BFB\u53D6", "\u5199\u5165", "\u6267\u884C", "\u5176\u4ED6"] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: str(data.changeDefinition) || "\u53EF\u8BC6\u522B\u8C03\u7528\u6B21\u6570\uFF0C\u4E0E Git \u53D8\u66F4\u884C\u6570\u53E3\u5F84\u4E0D\u540C\u3002" })
        ] }) : null
      ] }),
      view === "tools" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: `\u8C03\u7528\u6392\u540D \xB7 ${fmtInt(totals.toolCalls)} \u6B21`, children: [
        !arr(data.tools).length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u5F53\u524D\u8303\u56F4\u6CA1\u6709\u5DF2\u8BC6\u522B\u7684\u5DE5\u5177\u8C03\u7528" }) : null,
        arr(data.tools).map((row, i) => {
          const max = Math.max(1, ...arr(data.tools).map((r) => num(r.count) ?? 0));
          return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: i > 0 ? 10 : 6 }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", children: [
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }, children: str(row.name) }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("b", { style: { fontVariantNumeric: "tabular-nums" }, children: fmtInt(row.count) })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-bar", style: { marginTop: 4 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("i", { style: { width: `${((num(row.count) ?? 0) / max * 100).toFixed(1)}%`, background: PALETTE[1] } }) })
          ] }, `${str(row.name)}-${i}`);
        })
      ] }) : null
    ] }),
    (num(scope.skippedRecords) ?? 0) > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
      fmtInt(scope.skippedRecords),
      " \u6761\u8FC7\u5927\u6216\u5F02\u5E38\u8BB0\u5F55\u8DF3\u8FC7"
    ] }) : null
  ] });
}
function QuotaCodexSection({ data, busy, onAuto, onRefresh }) {
  const points = arr(data.points);
  const latest = obj(data.latest);
  const primary = obj(latest.primary);
  const secondary = obj(latest.secondary);
  const last = points.length ? points[points.length - 1] : null;
  const remaining = (key) => {
    const used = last ? num(last[key]) : null;
    return used == null ? "\u2014" : `${Math.max(0, Math.min(100, 100 - used)).toFixed(1)}%`;
  };
  const routing = obj(data.routing);
  const measured = (num(routing.measuredRequests) ?? 0) > 0;
  const failedRecent = arr(routing.recent).filter((r) => r.failed === true);
  const [openErr, setOpenErr] = React3.useState({});
  if (!points.length && num(data.sampleCount) == null) {
    return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u8D26\u53F7\u989D\u5EA6\u5386\u53F2", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6682\u65E0\u989D\u5EA6\u91C7\u6837\u8BB0\u5F55\uFF0C\u53EF\u5237\u65B0\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u989D\u5EA6\u89E6\u53D1\u9996\u6B21\u91C7\u6837\u3002" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { marginTop: 8 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: busy, onClick: onRefresh, children: "\u5237\u65B0\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u989D\u5EA6" }) })
    ] });
  }
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u8D26\u53F7\u989D\u5EA6\u5386\u53F2", aside: fmtClock(str(data.updatedAt)) || void 0, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["5 \u5C0F\u65F6\u989D\u5EA6\u5269\u4F59", remaining("primary")], ["\u6BCF\u5468\u989D\u5EA6\u5269\u4F59", remaining("secondary")], ["\u771F\u5B9E\u91C7\u6837\u70B9", fmtInt(data.sampleCount)], ["\u8F6C\u53D1\u8BF7\u6C42", fmtInt(routing.requests)]] }),
      str(latest.plan) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: [
        "\u5957\u9910 ",
        str(latest.plan)
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u6700\u65B0\u8D26\u53F7\u8BB0\u5F55\uFF1A5 \u5C0F\u65F6\u91CD\u7F6E ",
        fmtTimeMs(msOf(primary.reset_at, true)),
        " \xB7 \u6BCF\u5468\u91CD\u7F6E ",
        fmtTimeMs(msOf(secondary.reset_at, true))
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
        "\u56FE\u4E2D ",
        points.length,
        " \u4E2A\u91C7\u6837\u70B9",
        num(data.displayedCount) != null && num(data.sampleCount) != null && num(data.displayedCount) < num(data.sampleCount) ? " \xB7 \u6309\u65F6\u95F4\u62BD\u6837\u663E\u793A" : ""
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        LineChart,
        {
          percent: true,
          labels: ["5 \u5C0F\u65F6\u5269\u4F59", "\u6BCF\u5468\u5269\u4F59"],
          points: points.map((p) => ({
            label: fmtTimeMs(msOf(p.timestamp, true)).slice(0, 10),
            values: [num(p.primary) != null ? Math.max(0, Math.min(100, 100 - num(p.primary))) : null, num(p.secondary) != null ? Math.max(0, Math.min(100, 100 - num(p.secondary))) : null]
          }))
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { marginTop: 10 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { children: "\u6BCF 5 \u5206\u949F\u81EA\u52A8\u91C7\u6837" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u8BB0\u5F55\u7535\u8111\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u7684\u771F\u5B9E\u989D\u5EA6" })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { style: { display: "inline-flex", alignItems: "center", gap: 6, flex: "none", cursor: busy ? "default" : "pointer" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { type: "checkbox", checked: data.autoSample !== false, disabled: busy, onChange: (e) => onAuto(e.target.checked), "aria-label": "\u6BCF 5 \u5206\u949F\u81EA\u52A8\u91C7\u6837" }),
          data.autoSample !== false ? "\u5DF2\u5F00\u542F" : "\u5DF2\u5173\u95ED"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { marginTop: 8 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: busy, onClick: onRefresh, children: "\u5237\u65B0\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u989D\u5EA6" }) }),
      str(data.lastError) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", style: { marginTop: 6 }, children: str(data.lastError) }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u5DE5\u4F5C\u53F0\u8F6C\u53D1\u7528\u91CF", children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u8F93\u5165 Token", measured ? fmtCount(routing.inputTokens) : "\u2014"], ["\u8F93\u51FA Token", measured ? fmtCount(routing.outputTokens) : "\u2014"], ["\u6536\u5230\u7528\u91CF\u7684\u54CD\u5E94", fmtInt(routing.measuredRequests)], ["\u5931\u8D25\u8BF7\u6C42", fmtInt(routing.failed)]] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: "\u4EC5\u7EDF\u8BA1\u7ECF\u8FC7\u5DE5\u4F5C\u53F0\u7684\u8BF7\u6C42\uFF0C\u7ED5\u8FC7\u5DE5\u4F5C\u53F0\u7684\u8C03\u7528\u7531\u5BF9\u5E94\u6765\u6E90\u7684 Token \u7EDF\u8BA1\u663E\u793A\u3002" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: "\u6700\u8FD1\u8BF7\u6C42\u4E2D\u7684\u5931\u8D25\u8BB0\u5F55", children: [
      !failedRecent.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6700\u8FD1\u8BF7\u6C42\u4E2D\u6CA1\u6709\u5931\u8D25\u8BB0\u5F55" }) : null,
      failedRecent.map((row, i) => {
        const err = obj(row.error);
        const expanded = openErr[i] === true;
        return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
          i > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("hr", { className: "cmc-stat-hr" }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", "aria-expanded": expanded, onClick: () => setOpenErr((p) => ({ ...p, [i]: !p[i] })), style: { display: "block", width: "100%", textAlign: "left", border: 0, background: "transparent", color: "inherit", padding: 0, cursor: "pointer" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { fontWeight: 600, overflowWrap: "anywhere" }, children: [
              str(row.model) || "\u2014",
              " \xB7 HTTP ",
              fmtInt(row.status)
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
              fmtTimeMs(msOf(row.timestamp, true)),
              " \xB7 ",
              str(err.label) || str(row.errorCode) || "\u8BF7\u6C42\u5931\u8D25"
            ] })
          ] }),
          expanded ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 3, marginTop: 4 }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { color: "inherit" }, children: str(err.message) || "\u65E7\u8BB0\u5F55\u672A\u4FDD\u5B58\u9519\u8BEF\u8BE6\u60C5" }),
            str(err.hint) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: str(err.hint) }) : null,
            str(err.requestId) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
              "\u8BF7\u6C42 ID\uFF1A",
              str(err.requestId)
            ] }) : null
          ] }) : null
        ] }, i);
      })
    ] })
  ] });
}
function parseQuotaHistory(data) {
  const byKey = /* @__PURE__ */ new Map();
  const rows = [];
  for (const point of arr(data.points)) {
    const at = Date.parse(str(point.at));
    if (Number.isNaN(at)) continue;
    const status = str(point.status) || "fresh";
    for (const w of arr(point.windows)) {
      const remaining = num(w.remainingPercent);
      if (remaining == null || remaining < 0 || remaining > 100) continue;
      const key = str(w.key) || str(w.label) || "quota";
      const label = str(w.label) || key;
      let series2 = byKey.get(key);
      if (!series2) {
        series2 = { key, label, points: [], rows: [] };
        byKey.set(key, series2);
      }
      series2.points.push({ at, remaining });
      const row = { at, label, remaining, resetsAt: str(w.resetsAt), status };
      series2.rows.push(row);
      rows.push(row);
    }
  }
  const series = [...byKey.values()];
  for (const s of series) {
    s.points.sort((a, b) => a.at - b.at);
    s.rows.sort((a, b) => b.at - a.at);
  }
  rows.sort((a, b) => b.at - a.at);
  return { series, rows, note: str(data.note) };
}
function QuotaUnifiedSection({ data, sourceId, days, busy, onRefresh }) {
  const parsed = React3.useMemo(() => parseQuotaHistory(data), [data]);
  const [selected, setSelected] = React3.useState("all");
  React3.useEffect(() => setSelected("all"), [sourceId, days]);
  const title = QUOTA_SOURCES.find(([v]) => v === sourceId)?.[1] || sourceId;
  const visibleSeries = selected === "all" || !parsed.series.some((s) => s.key === selected) ? parsed.series : parsed.series.filter((s) => s.key === selected);
  const visibleRows = parsed.rows.filter((r) => visibleSeries.some((s) => s.rows.includes(r))).slice(0, 40);
  const latestAt = parsed.rows.length ? fmtTimeMs(parsed.rows[0].at) : "\u2014";
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(Card, { title: `${title} \xB7 \u989D\u5EA6\u53D8\u5316\u8868`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Metrics, { items: [["\u6307\u6807\u6570", String(parsed.series.length)], ["\u91C7\u6837\u70B9", String(parsed.series.reduce((n, s) => n + s.points.length, 0))], ["\u65F6\u95F4\u8303\u56F4", `\u8FD1 ${days} \u5929`], ["\u6700\u65B0\u91C7\u96C6", latestAt]] }),
    parsed.series.length > 1 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { marginTop: 10 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u7B5B\u9009\u6307\u6807", value: selected, options: [["all", `\u5168\u90E8\u6307\u6807 (${parsed.series.length})`], ...parsed.series.map((s) => [s.key, s.label])], onChange: setSelected, disabled: busy }) }) : null,
    visibleSeries.length ? visibleSeries.map((s, si) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { marginTop: 10 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { color: PALETTE[si % PALETTE.length] }, children: "\u25CF" }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }, children: s.label }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("b", { children: s.points.length ? `${Math.round(s.points[s.points.length - 1].remaining)}%` : "\u2014" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(LineChart, { percent: true, labels: [s.label], points: s.points.map((p) => ({ label: fmtTimeMs(p.at).slice(0, 10), values: [p.remaining] })) })
    ] }, s.key)) : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 8 }, children: "\u6240\u9009\u65F6\u95F4\u6BB5\u5185\u6682\u65E0\u91C7\u96C6\u8BB0\u5F55\uFF0C\u53EF\u5148\u5237\u65B0\u5F53\u524D\u8D26\u53F7\u989D\u5EA6\u89E6\u53D1\u9996\u6B21\u91C7\u6837\u3002" }),
    parsed.note ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", style: { marginTop: 6 }, children: parsed.note }) : null,
    visibleRows.length ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { marginTop: 10 }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { fontWeight: 600 }, children: [
        "\u8FD1\u671F\u91C7\u6837\u660E\u7EC6\uFF08\u6700\u8FD1 ",
        visibleRows.length,
        " \u6761\uFF09"
      ] }),
      visibleRows.map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { padding: "7px 10px", marginTop: 6, borderRadius: 8, background: "color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 8%,transparent)" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { overflowWrap: "anywhere" }, children: row.label }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", style: { fontSize: 11 }, children: [
            fmtTimeMs(row.at),
            row.status === "stale" ? " \xB7 \u4E0A\u6B21\u8BB0\u5F55" : "",
            row.resetsAt ? ` \xB7 \u91CD\u7F6E ${fmtTimeMs(Date.parse(row.resetsAt))}` : ""
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("b", { style: { color: row.remaining < 10 ? "var(--dsw-alias-state-error-primary,#d1242f)" : void 0, fontVariantNumeric: "tabular-nums" }, children: [
          Math.round(row.remaining),
          "%"
        ] })
      ] }, i))
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { marginTop: 10 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", className: "cmc-stat-btn", disabled: busy, onClick: onRefresh, children: [
      "\u5237\u65B0 ",
      title,
      " \u989D\u5EA6"
    ] }) })
  ] });
}
function Statistics({ api, quotaOverview, initialPage: initialPage2 }) {
  const [tab, setTab] = React3.useState(initialPage2);
  const isOverview = tab === "overview";
  const section = ANALYSIS.some(([id]) => tab === id) ? "analysis" : tab === "quota" ? "overview" : tab;
  React3.useEffect(() => {
    const openQuota = () => {
      setTab("overview");
      setDrill(null);
      setMessage("");
    };
    window.addEventListener("cmc-usage:show-quota", openQuota);
    return () => window.removeEventListener("cmc-usage:show-quota", openQuota);
  }, []);
  const [drill, setDrill] = React3.useState(null);
  const rankScroll = React3.useRef(null);
  const content = React3.useRef(null);
  const [range, setRange] = React3.useState("today");
  const [source, setSource] = React3.useState("all");
  const [tokenModel, setTokenModel] = React3.useState("all");
  const [tokenTier, setTokenTier] = React3.useState("all");
  const [tokenEffort, setTokenEffort] = React3.useState("all");
  const [filtersOpen, setFiltersOpen] = React3.useState(false);
  const [reqSource, setReqSource] = React3.useState("all");
  const [reqPurpose, setReqPurpose] = React3.useState("all");
  const [reqProtocol, setReqProtocol] = React3.useState("all");
  const [reqModelDraft, setReqModelDraft] = React3.useState("");
  const [reqModel, setReqModel] = React3.useState("all");
  const [cursors, setCursors] = React3.useState([""]);
  const [speedSource, setSpeedSource] = React3.useState("native");
  const [speedModel, setSpeedModel] = React3.useState("all");
  const [speedProvider, setSpeedProvider] = React3.useState("all");
  const [quotaSource, setQuotaSource] = React3.useState("codex");
  const [quotaDays, setQuotaDays] = React3.useState("7");
  const [quotaAccount, setQuotaAccount] = React3.useState("");
  const [accounts, setAccounts] = React3.useState([]);
  const [accountsError, setAccountsError] = React3.useState("");
  const [from, setFrom] = React3.useState(() => localInputValue(new Date(Date.now() - 6 * 864e5)));
  const [to, setTo] = React3.useState(() => localInputValue(/* @__PURE__ */ new Date()));
  const [data, setData] = React3.useState(null);
  const [dataRoute, setDataRoute] = React3.useState("");
  const [loading, setLoading] = React3.useState(false);
  const [busy, setBusy] = React3.useState("");
  const [error, setError] = React3.useState("");
  const [message, setMessage] = React3.useState("");
  const [reloadTick, setReloadTick] = React3.useState(0);
  const [tpsIndex, setTpsIndex] = React3.useState(/* @__PURE__ */ new Map());
  const apiRef = React3.useRef(api);
  apiRef.current = api;
  const seqRef = React3.useRef(0);
  const accountsSeqRef = React3.useRef(0);
  const isActivityView = tab === "activity";
  const isQuota = tab === "quota";
  const hourlySameDay = range === "custom" && from.slice(0, 10) === to.slice(0, 10);
  const route = React3.useMemo(() => {
    if (tab === "overview") return "";
    const rangeParams = {};
    if (range === "custom" && !isQuota && !isActivityView) {
      if (!from || !to || from > to) return null;
      rangeParams.from = from;
      rangeParams.to = to;
    }
    if (tab === "tokens" || tab === "rank") {
      return ROOT + "tokens" + queryString({
        range,
        ...rangeParams,
        source,
        ...tab === "tokens" && source === "codex" && [tokenModel, tokenTier, tokenEffort].some((v) => v !== "all") ? { model: tokenModel, tier: tokenTier, effort: tokenEffort } : {}
      });
    }
    if (tab === "requests") {
      return ROOT + "requests" + queryString({
        range,
        ...rangeParams,
        source: reqSource,
        purpose: reqPurpose,
        protocol: reqProtocol,
        model: reqModel || "all",
        cursor: cursors[cursors.length - 1] || "",
        limit: 50
      });
    }
    if (tab === "speed") {
      return ROOT + "speed" + queryString({
        range,
        ...rangeParams,
        source: speedSource,
        model: speedModel,
        ...speedSource === "router" ? { provider: speedProvider } : {}
      });
    }
    if (isQuota) {
      if (quotaSource === "codex") return ROOT + "quota" + queryString({ days: quotaDays, ...quotaAccount ? { account: quotaAccount } : {} });
      return ROOT + "quotas/history" + queryString({ source: quotaSource, days: quotaDays, ...quotaAccount ? { accountId: quotaAccount } : {} });
    }
    const view = tab;
    return ROOT + "activity" + queryString({
      range: view === "activity" ? "year" : range,
      ...!isActivityView && range === "custom" ? rangeParams : {},
      view,
      source: view === "activity" ? source : "codex"
    });
  }, [tab, range, from, to, source, tokenModel, tokenTier, tokenEffort, reqSource, reqPurpose, reqProtocol, reqModel, cursors, speedSource, speedModel, speedProvider, quotaSource, quotaDays, quotaAccount, isQuota, isActivityView]);
  React3.useEffect(() => {
    const seq = ++seqRef.current;
    if (!route) {
      setLoading(false);
      setError(isOverview ? "" : "\u8BF7\u9009\u62E9\u6709\u6548\u7684\u5F00\u59CB\u4E0E\u7ED3\u675F\u65F6\u95F4");
      return void 0;
    }
    setLoading(true);
    setError("");
    apiRef.current("GET", route).then(async (payload) => {
      if (seqRef.current !== seq) return;
      const result = obj(payload);
      if (drill && cursors.length === 1 && reqModel === drill.model && !arr(result.rows).length) {
        const original = arr(result.modelOptions).map((o) => str(o.value)).find((id) => modelKey(id) === modelKey(reqModel));
        if (original && original !== reqModel) {
          setReqModel(original);
          setReqModelDraft(original);
          return;
        }
      }
      setData(result);
      setDataRoute(route);
      if (arr(result.pendingSources).length) {
        const complete = await apiRef.current("GET", route);
        if (seqRef.current !== seq) return;
        setData(obj(complete));
      }
      setLoading(false);
    }).catch((e) => {
      if (seqRef.current !== seq) return;
      setError(errorText(e));
      setLoading(false);
    });
    return () => {
      seqRef.current += 1;
    };
  }, [route, reloadTick]);
  React3.useEffect(() => {
    if (!(tab === "quota" && quotaSource === "codex")) return void 0;
    const seq = ++accountsSeqRef.current;
    apiRef.current("GET", ROOT + "accounts").then((payload) => {
      if (accountsSeqRef.current !== seq) return;
      const items = arr(obj(payload).items).filter((r) => str(r.id)).map((r) => [str(r.id), `${str(r.label) || "\u5DF2\u4FDD\u5B58\u8D26\u53F7"}${r.active === true ? " \xB7 \u5F53\u524D" : ""}`]);
      setAccounts(items);
      setAccountsError("");
    }).catch((e) => {
      if (accountsSeqRef.current !== seq) return;
      setAccountsError(errorText(e));
    });
    return () => {
      accountsSeqRef.current += 1;
    };
  }, [tab, quotaSource, reloadTick]);
  const tpsRoute = React3.useMemo(() => {
    if (tab !== "rank" || source !== "all" && source !== "codex") return "";
    const params = { range, source: "native", model: "all", detail: "summary" };
    if (range === "custom") {
      params.from = from;
      params.to = to;
    }
    return ROOT + "speed" + queryString(params);
  }, [tab, source, range, from, to]);
  React3.useEffect(() => {
    setTpsIndex(/* @__PURE__ */ new Map());
    if (!tpsRoute || !route || route !== dataRoute) return void 0;
    let cancelled = false;
    apiRef.current("GET", tpsRoute).then((payload) => {
      if (cancelled) return;
      const byModel = /* @__PURE__ */ new Map();
      for (const g of arr(obj(payload).groups)) {
        const k = modelKey(str(g.model));
        const output = num(g.outputTokens);
        const duration = num(g.durationMs);
        if (!k || output == null || duration == null || output <= 0 || duration <= 0) continue;
        const prev = byModel.get(k) || { output: 0, duration: 0 };
        prev.output += output;
        prev.duration += duration;
        byModel.set(k, prev);
      }
      const next = /* @__PURE__ */ new Map();
      for (const [k, v] of byModel) if (v.duration > 0) next.set(k, v.output / v.duration * 1e3);
      setTpsIndex(next);
    }).catch(() => {
    });
    return () => {
      cancelled = true;
    };
  }, [tpsRoute, route, dataRoute, reloadTick]);
  const displayData = dataRoute === route ? data : null;
  const tokenOptions = obj(displayData?.options);
  const resetTokenFilters = () => {
    setTokenModel("all");
    setTokenTier("all");
    setTokenEffort("all");
  };
  const resetRequests = () => setCursors([""]);
  const openCalls = (model, selectedSource) => {
    if (!displayData) return;
    rankScroll.current = content.current?.scrollTop ?? 0;
    setDrill({ model, data: displayData, route: dataRoute });
    setReqSource(selectedSource);
    setReqModel(model);
    setReqModelDraft(model);
    setReqPurpose("all");
    setReqProtocol("all");
    resetRequests();
    setTab("requests");
  };
  const backToRanking = () => {
    if (!drill) return;
    setData(drill.data);
    setDataRoute(drill.route);
    setTab("rank");
    setDrill(null);
  };
  React3.useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = tab === "rank" ? rankScroll.current ?? 0 : 0;
    if (tab !== "requests") rankScroll.current = null;
  }, [tab, route]);
  const runAction = React3.useCallback(async (name, body, success) => {
    if (busy) return;
    setBusy(name);
    setError("");
    setMessage("");
    try {
      await apiRef.current("POST", ROOT + name, body);
      setMessage(success);
      setReloadTick((v) => v + 1);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }, [busy]);
  const showIndex = displayData && tab !== "rank" && tab !== "speed" && tab !== "quota" && tab !== "requests" && (obj(displayData.progress ?? displayData.index) && Object.keys(obj(displayData.progress ?? displayData.index)).length > 0);
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-statistics-panel", style: { display: "flex", flexDirection: "column", width: "100%", height: "100%", maxHeight: "100%", minWidth: 0, boxSizing: "border-box" }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("style", { children: css }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("header", { style: usageTitleStyles.bar, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("strong", { style: usageTitleStyles.title, children: "\u7528\u91CF\u7EDF\u8BA1" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-updated", role: "status", style: usageTitleStyles.summary, children: loading ? "\u6B63\u5728\u8BFB\u53D6\u2026" : displayData?.refreshing ? "\u5237\u65B0\u4E2D" : str(displayData?.updatedAt) ? `\u66F4\u65B0\u4E8E ${fmtClock(displayData.updatedAt)}` : "" }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { flex: 1 } }),
      !isOverview && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-icon-btn", "aria-label": "\u5237\u65B0\u7528\u91CF\u7EDF\u8BA1", title: "\u5237\u65B0\u7528\u91CF\u7EDF\u8BA1", disabled: loading || Boolean(busy), onClick: () => setReloadTick((v) => v + 1), children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(UsageRefreshIcon, {}) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-tabs", role: "tablist", "aria-label": "\u7EDF\u8BA1\u9875\u7B7E", onKeyDown: (e) => {
      const idx = TABS.findIndex(([id]) => id === section);
      const next = e.key === "ArrowLeft" ? (idx + TABS.length - 1) % TABS.length : e.key === "ArrowRight" ? (idx + 1) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
      if (next < 0) return;
      e.preventDefault();
      const button = e.currentTarget.querySelectorAll("button")[next];
      button.focus();
      button.click();
    }, children: TABS.map(([id, label]) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      "button",
      {
        role: "tab",
        type: "button",
        id: "cmc-stat-tab-" + id,
        "aria-controls": "cmc-stat-body",
        "aria-selected": id === section,
        tabIndex: id === section ? 0 : -1,
        onClick: () => {
          if (id === section) return;
          if (id === "rank" && drill) {
            backToRanking();
            return;
          }
          setDrill(null);
          setTab(id === "analysis" ? "speed" : id);
          setMessage("");
        },
        children: label
      },
      id
    )) }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { flex: "none", display: "flex", flexDirection: "column", gap: 8, padding: "10px 16px", minWidth: 0, maxHeight: "45%", overflowY: "auto" }, children: [
      section === "analysis" && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u5206\u6790\u7C7B\u578B", options: ANALYSIS, value: tab, onChange: setTab }),
      section === "overview" && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u989D\u5EA6\u89C6\u56FE", options: [["overview", "\u5F53\u524D\u989D\u5EA6"], ["quota", "\u5386\u53F2\u8D8B\u52BF"]], value: tab, onChange: setTab }),
      drill && /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", onClick: backToRanking, children: "\u2039 \u8FD4\u56DE\u6392\u884C" }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("strong", { style: { overflowWrap: "anywhere" }, children: reqModel === "all" ? "\u5168\u90E8\u6A21\u578B" : reqModel }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-muted", children: sourceLabel(reqSource) })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { hidden: isOverview || isActivityView || tab === "requests", style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-start", minWidth: 0 }, children: tab === "tokens" || tab === "rank" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 307px", minWidth: 0, alignSelf: "flex-end" }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u65F6\u95F4\u8303\u56F4", options: RANGES, value: range, onChange: (v) => {
          setRange(v);
          resetRequests();
        } }) }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 110px", minWidth: 100 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6765\u6E90", value: source, options: SOURCES, onChange: (v) => {
          setSource(v);
          resetTokenFilters();
        } }) })
      ] }) : tab === "requests" || isOverview ? null : tab === "quota" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 180px", minWidth: 0 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u914D\u989D\u65F6\u95F4", options: QUOTA_DAYS, value: quotaDays, onChange: setQuotaDays }) }) : !isActivityView ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 100%", minWidth: 0 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u65F6\u95F4\u8303\u56F4", options: RANGES, value: range, onChange: (v) => {
        setRange(v);
        resetRequests();
      } }) }) : null }),
      range === "custom" && section !== "overview" && !isActivityView ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "cmc-stat-field", children: [
          "\u5F00\u59CB\uFF08\u7535\u8111\u672C\u5730\u65F6\u95F4\uFF09",
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { type: "datetime-local", value: from, onChange: (e) => {
            setFrom(e.target.value);
            resetRequests();
          } })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "cmc-stat-field", children: [
          "\u7ED3\u675F",
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { type: "datetime-local", value: to, onChange: (e) => {
            setTo(e.target.value);
            resetRequests();
          } })
        ] }),
        from && to && from > to ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-error", children: "\u5F00\u59CB\u65F6\u95F4\u4E0D\u80FD\u665A\u4E8E\u7ED3\u675F\u65F6\u95F4" }) : null
      ] }) : null,
      tab === "requests" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 8 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 auto", minWidth: 0 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Seg, { label: "\u8BF7\u6C42\u65F6\u95F4\u8303\u56F4", options: REQUEST_RANGES, value: range, onChange: (v) => {
          setRange(v);
          resetRequests();
        } }) }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("details", { open: !drill, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("summary", { style: { cursor: "pointer" }, children: "\u7B5B\u9009\u8C03\u7528" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "grid", gap: 8, marginTop: 8 }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6765\u6E90", value: reqSource, options: REQUEST_SOURCES, onChange: (v) => {
                setReqSource(v);
                resetRequests();
              } }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u8BF7\u6C42\u7C7B\u578B", value: reqPurpose, options: REQUEST_PURPOSES, onChange: (v) => {
                setReqPurpose(v);
                resetRequests();
              } })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u534F\u8BAE", value: reqProtocol, options: REQUEST_PROTOCOLS, onChange: (v) => {
              setReqProtocol(v);
              resetRequests();
            } }) }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }, children: [
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6A21\u578B", value: reqModel, options: [["all", "\u5168\u90E8\u6A21\u578B"], ...arr(displayData?.modelOptions).map((o) => [str(o.value), str(o.label) || str(o.value).split("::").pop() || str(o.value)]).filter(([v]) => v)], onChange: (v) => {
                setReqModel(v);
                setReqModelDraft(v === "all" ? "" : v);
                resetRequests();
              } }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "cmc-stat-field", children: [
                "\u6A21\u578B ID",
                /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("input", { value: reqModelDraft, maxLength: 300, placeholder: "\u7559\u7A7A\u67E5\u770B\u5168\u90E8\u6A21\u578B", onChange: (e) => setReqModelDraft(e.target.value), onKeyDown: (e) => {
                  if (e.key === "Enter") {
                    setReqModel(reqModelDraft.trim() || "all");
                    resetRequests();
                  }
                } })
              ] }),
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: loading, onClick: () => {
                setReqModel(reqModelDraft.trim() || "all");
                resetRequests();
              }, children: "\u67E5\u8BE2\u6A21\u578B" })
            ] }),
            displayData?.modelOptionsTruncated === true ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6A21\u578B\u5019\u9009\u8FC7\u591A\u5DF2\u622A\u65AD\uFF0C\u53EF\u7528\u6A21\u578B ID \u76F4\u63A5\u67E5\u8BE2\u3002" }) : null
          ] })
        ] }, drill ? "drill" : "direct"),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 260px", minWidth: 0 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
            RetentionSetting,
            {
              api,
              path: ROOT + "request-retention",
              label: "\u660E\u7EC6\u4FDD\u7559\u5929\u6570",
              defaultDays: RETENTION_DEFAULT_DAYS,
              hint: "\u8D85\u8FC7\u4FDD\u7559\u5929\u6570\u7684\u660E\u7EC6\u5C06\u88AB\u6E05\u7406\uFF1B\u6E05\u7406\u540E\u53EA\u4FDD\u7559\u7EDF\u8BA1\uFF0C\u6269\u5927\u5929\u6570\u4E0D\u80FD\u6062\u590D\u5DF2\u6E05\u7406\u7684\u660E\u7EC6\u3002",
              savedMessage: (days) => `\u660E\u7EC6\u4FDD\u7559\u5929\u6570\u5DF2\u4FDD\u5B58\u4E3A ${days} \u5929`
            }
          ) }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { style: { flex: "1 1 260px", minWidth: 0 }, children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
            RetentionSetting,
            {
              api,
              path: ROOT + "subagent-retention",
              label: "\u5B50\u4EE3\u7406\u4F1A\u8BDD\u4FDD\u7559\u5929\u6570",
              defaultDays: SUBAGENT_RETENTION_DEFAULT_DAYS,
              hint: "\u4EC5\u6E05\u7406\u5DF2\u7ED3\u675F\u7684\u5B50\u4EE3\u7406\u4F1A\u8BDD\uFF1B\u6E05\u7406\u540E\uFF0C\u5176\u7528\u91CF\u5F52\u5165\u539F\u7236\u4F1A\u8BDD\u7684\u300C\u5DF2\u5220\u9664\u5B50\u4EE3\u7406\u300D\u3002",
              savedMessage: (days) => `\u5B50\u4EE3\u7406\u4F1A\u8BDD\u4FDD\u7559\u5929\u6570\u5DF2\u4FDD\u5B58\u4E3A ${days} \u5929\uFF1B\u4EC5\u6E05\u7406\u5DF2\u7ED3\u675F\u7684\u5B50\u4EE3\u7406\u4F1A\u8BDD\uFF0C\u5176\u7528\u91CF\u5F52\u5165\u539F\u7236\u4F1A\u8BDD\u7684\u300C\u5DF2\u5220\u9664\u5B50\u4EE3\u7406\u300D\u3002`
            }
          ) })
        ] })
      ] }) : null,
      tab === "speed" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6765\u6E90", value: speedSource, options: [["native", "Codex \u4F1A\u8BDD"], ["router", "\u5DE5\u4F5C\u53F0\u8BF7\u6C42"]], onChange: (v) => {
          setSpeedSource(v);
          setSpeedModel("all");
          setSpeedProvider("all");
        } }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6A21\u578B", value: speedModel, options: serverOptions(obj(displayData?.options).model), onChange: setSpeedModel }),
        speedSource === "router" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u63D0\u4F9B\u5546", value: speedProvider, options: serverOptions(obj(displayData?.options).provider), onChange: setSpeedProvider }) : null
      ] }) : null,
      isActivityView ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6765\u6E90", value: source, options: SOURCES, onChange: (v) => {
        setSource(v);
        resetTokenFilters();
      } }) : null,
      tab === "tokens" && source === "codex" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-card", style: { padding: "8px 12px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("button", { type: "button", "aria-expanded": filtersOpen, onClick: () => setFiltersOpen((v) => !v), style: { display: "flex", width: "100%", alignItems: "center", gap: 8, border: 0, background: "transparent", color: "inherit", padding: "2px 0", cursor: "pointer", textAlign: "left" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { fontWeight: 600 }, children: "\u7B5B\u9009" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-muted", style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, children: (() => {
            const active = [
              tokenModel !== "all" ? optLabel(serverOptions(tokenOptions.model), tokenModel) : "",
              tokenTier !== "all" ? optLabel(serverOptions(tokenOptions.tier).concat([["v:fast", "Fast"], ["v:standard", "\u6807\u51C6"]]), tokenTier) : "",
              tokenEffort !== "all" ? optLabel(serverOptions(tokenOptions.effort), tokenEffort) : ""
            ].filter(Boolean);
            return active.length ? active.join(" \xB7 ") : "\u5168\u90E8\u6A21\u578B";
          })() }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { "aria-hidden": "true", children: filtersOpen ? "\u25B4" : "\u25BE" })
        ] }),
        filtersOpen ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u6A21\u578B", value: tokenModel, options: serverOptions(tokenOptions.model), onChange: setTokenModel }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u670D\u52A1\u7B49\u7EA7", value: tokenTier, options: serverOptions(tokenOptions.tier).concat([["v:fast", "Fast"], ["v:standard", "\u6807\u51C6"]]), onChange: setTokenTier })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u63A8\u7406\u5F3A\u5EA6", value: tokenEffort, options: serverOptions(tokenOptions.effort), onChange: setTokenEffort }),
            /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", onClick: resetTokenFilters, children: "\u91CD\u7F6E" })
          ] })
        ] }) : null
      ] }) : null,
      isQuota ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 8 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u989D\u5EA6\u6765\u6E90", value: quotaSource, options: QUOTA_SOURCES, onChange: (v) => {
          setQuotaSource(v);
          setQuotaAccount("");
        } }),
        quotaSource === "codex" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Field, { label: "\u989D\u5EA6\u8D26\u53F7", value: quotaAccount, options: [["", "\u5F53\u524D\u8D26\u53F7"], ...accounts], onChange: setQuotaAccount }),
          accountsError ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-error", children: accountsError }) : null
        ] }) : null
      ] }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { id: "cmc-stat-body", role: "tabpanel", "aria-labelledby": "cmc-stat-tab-" + section, ref: content, style: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", display: "flex", flexDirection: "column", gap: 10, padding: isOverview ? 0 : "0 16px 16px", boxSizing: "border-box", opacity: loading && displayData ? 0.55 : 1 }, children: [
      error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-card", role: "alert", style: { display: "flex", alignItems: "center", gap: 8 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-error", style: { flex: "1 1 auto", minWidth: 0 }, children: error }),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: loading, onClick: () => setReloadTick((v) => v + 1), children: "\u91CD\u8BD5" })
      ] }) : null,
      message ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-ok", role: "status", children: message }) : null,
      (tab === "rank" && displayData || drill) && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { hidden: tab !== "rank", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(ModelRanking, { data: drill?.data ?? displayData, source, onCalls: openCalls, tpsIndex }) }),
      isOverview ? quotaOverview : !displayData && error ? null : !displayData ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-card", role: "status", "aria-label": "\u6B63\u5728\u8BFB\u53D6", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u6B63\u5728\u8BFB\u53D6\u6240\u9009\u8303\u56F4\u2026" }) }) : tab === "rank" ? null : tab === "tokens" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(TokensSection, { data: displayData, source, range, hourlySameDay, routeKey: route || "" }) : tab === "requests" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { style: { fontWeight: 600, flex: "1 1 auto" }, children: "\u8BF7\u6C42\u8BB0\u5F55" }),
          loading ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "cmc-stat-muted", children: "\u6B63\u5728\u8BFB\u53D6" }) : null
        ] }),
        arr(displayData.coverage).some((r) => r.available === false) ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-muted", children: [
          "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6 ",
          arr(displayData.coverage).filter((r) => r.available === false).map((r) => sourceLabel(str(r.source))).join("\u3001")
        ] }) : null,
        !arr(displayData.rows).length && !loading ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-card", children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: "cmc-stat-muted", children: "\u5F53\u524D\u8303\u56F4\u6682\u65E0\u8BF7\u6C42\u8BB0\u5F55" }) }) : null,
        arr(displayData.rows).map((row, i) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(RequestCard, { row }, `${str(row.id) || i}`)),
        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "cmc-stat-rowline", style: { justifyContent: "space-between" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: loading || cursors.length <= 1, onClick: () => setCursors((c) => c.slice(0, -1)), children: "\u4E0A\u4E00\u9875" }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { className: "cmc-stat-muted", children: [
            "\u7B2C ",
            cursors.length,
            " \u9875"
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("button", { type: "button", className: "cmc-stat-btn", disabled: loading || displayData.hasMore !== true || !str(displayData.nextCursor), onClick: () => setCursors((c) => [...c, str(displayData.nextCursor)]), children: "\u4E0B\u4E00\u9875" })
        ] })
      ] }) : tab === "speed" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(SpeedSection, { data: displayData }) : isQuota ? quotaSource === "codex" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(QuotaCodexSection, { data: displayData, busy: Boolean(busy), onAuto: (enabled) => void runAction("quota/auto", { enabled }, enabled ? "\u5DF2\u5F00\u542F\u6BCF 5 \u5206\u949F\u81EA\u52A8\u91C7\u6837" : "\u5DF2\u5173\u95ED\u81EA\u52A8\u91C7\u6837"), onRefresh: () => void runAction("quota/refresh", {}, "\u5DF2\u5237\u65B0\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u989D\u5EA6") }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(QuotaUnifiedSection, { data: displayData, sourceId: quotaSource, days: quotaDays, busy: Boolean(busy), onRefresh: () => void runAction("quotas/refresh", { source: quotaSource }, `\u5DF2\u5237\u65B0 ${QUOTA_SOURCES.find(([v]) => v === quotaSource)?.[1] || quotaSource} \u989D\u5EA6`) }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(ActivitySection, { data: displayData, view: tab }),
      showIndex ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(IndexCard, { data: displayData, busy: Boolean(busy), onAction: (action) => void runAction("index", { action }, action === "pause" ? "\u6B63\u5728\u6682\u505C\u7EDF\u8BA1\u7D22\u5F15" : "\u5DF2\u8BF7\u6C42\u66F4\u65B0\u7EDF\u8BA1\u7D22\u5F15") }) : null
    ] })
  ] });
}

// plugins-src/@cmc/usage/src/client.tsx
var import_jsx_runtime4 = require("react/jsx-runtime");
var REQUEST_TIMEOUT_MS = 15e3;
var str2 = (v) => typeof v === "string" ? v : "";
var QUOTA_TAB_ID = "@cmc/usage/quota";
var QUOTA_TAB_KIND = "cmcQuota";
var QUOTA_TAB_TITLE = "\u989D\u5EA6\u603B\u89C8";
var STATS_TAB = { id: "@cmc/usage/statistics", kind: "cmcStatistics", priority: "extension", title: () => "\u7528\u91CF\u7EDF\u8BA1" };
var QUOTA_PANEL_KIND = "quota";
var QUOTA_OPEN_RIGHT_EVENT = "cmc-usage:open-right";
function errorText2(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return "\u7F51\u5173\u79BB\u7EBF\uFF0C\u989D\u5EA6\u6682\u65F6\u8BFB\u4E0D\u5230\uFF1B\u5355\u804A\u4E0D\u53D7\u5F71\u54CD";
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
async function usageApi(method, path, body) {
  return requestApi(method, "/api/console-management/" + path, body);
}
async function requestApi(method, full, body) {
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    const pending = body === void 0 ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, full.startsWith("/api/mobile-management/statistics/") ? 35e3 : REQUEST_TIMEOUT_MS);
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
async function usageGet(path) {
  return usageApi("GET", path);
}
function normalizeQuota(payload) {
  const sources = (Array.isArray(payload?.sources) ? payload.sources : []).map((row) => ({
    source: str2(row?.source || row?.sourceId || row?.id),
    label: str2(row?.label || row?.name || row?.source || row?.sourceId) || "\u989D\u5EA6",
    enabled: row?.enabled !== false,
    supported: row?.supported !== false,
    refreshing: row?.refreshing === true,
    error: str2(row?.error || ""),
    accounts: (Array.isArray(row?.accounts) ? row.accounts : []).map((account) => ({
      name: str2(account?.label || account?.name || account?.email || account?.id) || "\u8D26\u6237",
      active: account?.active === true,
      stale: account?.stale === true,
      error: str2(account?.error || account?.reason || ""),
      windows: (Array.isArray(account?.windows) ? account.windows : []).map((w) => ({
        name: str2(w?.name || w?.window || w?.label) || "\u7A97\u53E3",
        remainingPercent: typeof w?.remainingPercent === "number" && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null,
        resetsAt: str2(w?.resetsAt || w?.reset_at || ""),
        detail: str2(w?.detail || "")
      }))
    }))
  }));
  return { sources, updatedAt: str2(payload?.updatedAt || "") };
}
function quotaTabDefinition() {
  return {
    id: QUOTA_TAB_ID,
    kind: QUOTA_TAB_KIND,
    priority: "extension",
    title: () => QUOTA_TAB_TITLE
  };
}
var initialPage = "tokens";
function openQuotaTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    initialPage = "overview";
    ctx.sidebarRight.openTab(STATS_TAB.kind);
    window.dispatchEvent(new CustomEvent("cmc-usage:show-quota"));
    return true;
  } catch (error) {
    console.error("[cmc-usage] \u6253\u5F00\u989D\u5EA6\u603B\u89C8\u5931\u8D25\uFF1A", error);
    return false;
  }
}
function openQuotaRightPanel() {
  window.dispatchEvent(new CustomEvent(QUOTA_OPEN_RIGHT_EVENT));
}
var QUOTA_PANEL_CSS = `
.cmc-usage-right { container-type: inline-size; container-name: cmc-usage-right; }
.cmc-usage-right button, .cmc-usage-right input, .cmc-usage-right select { min-height: 24px; }
.cmc-usage-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
`;
function effectOrRun(ctx, fn, label) {
  if (typeof ctx.effect === "function") ctx.effect(fn, label);
  else fn();
}
var POLL_INTERVAL_MS = 3e3;
var POLL_MAX_ATTEMPTS = 20;
function quotaPollDecision(state) {
  if (!state.active || state.exhausted) return "idle";
  if (!state.anyRefreshing && !state.pendingConfirm) return "idle";
  if (state.attempts >= POLL_MAX_ATTEMPTS) return "exhausted";
  return "poll";
}
function QuotaTabBody(props) {
  const [sources, setSources] = React4.useState(void 0);
  const [updatedAt, setUpdatedAt] = React4.useState("");
  const [error, setError] = React4.useState("");
  const [notice, setNotice] = React4.useState("");
  const [loading, setLoading] = React4.useState(false);
  const [pendingConfirm, setPendingConfirm] = React4.useState(false);
  const [pollExhausted, setPollExhausted] = React4.useState(false);
  const [pollTick, setPollTick] = React4.useState(0);
  const attemptsRef = React4.useRef(0);
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  const documentHidden = typeof document !== "undefined" && document.hidden;
  const load = React4.useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const payload = normalizeQuota(await usageGet("quota-overview"));
      setSources(payload.sources);
      setUpdatedAt(payload.updatedAt);
      if (!payload.sources.some((s) => s.refreshing)) {
        setPendingConfirm(false);
        setNotice("");
      }
    } catch (e) {
      setError(errorText2(e));
    } finally {
      setLoading(false);
    }
  }, []);
  const refreshAll = React4.useCallback(async () => {
    attemptsRef.current = 0;
    setPollExhausted(false);
    setLoading(true);
    setError("");
    setNotice("");
    try {
      await usageApi("POST", "quota-overview/refresh", { source: "all" });
      setPendingConfirm(true);
      setNotice("\u5DF2\u89E6\u53D1\u5237\u65B0\uFF0C\u7A0D\u540E\u81EA\u52A8\u66F4\u65B0");
    } catch (e) {
      setError(errorText2(e));
    } finally {
      setLoading(false);
    }
    void load();
  }, [load]);
  const manualRefresh = React4.useCallback(() => {
    attemptsRef.current = 0;
    setPollExhausted(false);
    setNotice("");
    void load();
  }, [load]);
  const pollOnce = React4.useCallback(async () => {
    attemptsRef.current += 1;
    try {
      const payload = normalizeQuota(await usageGet("quota-overview"));
      setSources(payload.sources);
      setUpdatedAt(payload.updatedAt);
      setError("");
      if (!payload.sources.some((s) => s.refreshing)) {
        setPendingConfirm(false);
        setNotice("");
      }
    } catch (e) {
      setError(errorText2(e));
      setNotice("\u81EA\u52A8\u786E\u8BA4\u5237\u65B0\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\uFF1B\u53EF\u70B9\u51FB\u5237\u65B0\u518D\u8BD5");
      setPendingConfirm(false);
      setPollExhausted(true);
    }
  }, []);
  React4.useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return void 0;
    const onVisibility = () => setPollTick((v) => v + 1);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const anyRefreshing = (sources ?? []).some((s) => s.refreshing);
  React4.useEffect(() => {
    const decision = quotaPollDecision({
      active: tabActive && !documentHidden,
      anyRefreshing,
      pendingConfirm,
      exhausted: pollExhausted,
      attempts: attemptsRef.current
    });
    if (decision === "exhausted") {
      setPollExhausted(true);
      setPendingConfirm(false);
      setNotice("\u989D\u5EA6\u4ECD\u5728\u5237\u65B0\u4E2D\uFF0C\u81EA\u52A8\u786E\u8BA4\u5DF2\u505C\u6B62\uFF1B\u53EF\u70B9\u51FB\u5237\u65B0\u518D\u8BD5");
      return void 0;
    }
    if (decision !== "poll") return void 0;
    const timer = setTimeout(() => {
      if (typeof document !== "undefined" && document.hidden) {
        setPollTick((v) => v + 1);
        return;
      }
      void pollOnce();
    }, POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [tabActive, documentHidden, anyRefreshing, pendingConfirm, pollExhausted, pollTick, pollOnce, sources]);
  React4.useEffect(() => {
    void load();
  }, [load]);
  const bindCommands = tabInfo?.tab?.actions?.bindCommands;
  React4.useEffect(() => {
    if (typeof bindCommands !== "function") return void 0;
    return bindCommands({ refresh: manualRefresh });
  }, [bindCommands, manualRefresh]);
  const displaySources = pollExhausted && sources ? sources.map((s) => s.refreshing ? { ...s, refreshing: false } : s) : sources;
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)(
    "div",
    {
      className: "cmc-usage-right",
      style: {
        width: "100%",
        height: "100%",
        minWidth: 0,
        boxSizing: "border-box"
      },
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("style", { children: QUOTA_PANEL_CSS }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
          UsagePanel,
          {
            sources: displaySources,
            updatedAt,
            error,
            notice,
            loading,
            onRefresh: manualRefresh,
            onRefreshAll: () => void refreshAll()
          }
        )
      ]
    }
  );
}
function QuotaTabTitle() {
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { children: QUOTA_TAB_TITLE });
}
var triggerStyle = {
  fontSize: "12px",
  padding: "2px 6px",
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
};
function StatisticsTabBody(props) {
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { className: "cmc-usage-right", "data-cmc-statistics": "", style: { width: "100%", height: "100%", minWidth: 0, minHeight: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("style", { children: QUOTA_PANEL_CSS }),
    /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(Statistics, { api: requestApi, initialPage, quotaOverview: /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(QuotaTabBody, { useTabInfo: props?.useTabInfo }) })
  ] });
}
function apply(ctx) {
  const register = (fn, label) => {
    try {
      effectOrRun(ctx, fn, label);
    } catch (error) {
      console.error("[cmc-usage] \u6CE8\u518C\u5931\u8D25\uFF1A", error);
    }
  };
  const openStats = () => {
    initialPage = "tokens";
    ctx.sidebarRight?.openTab?.(STATS_TAB.kind);
  };
  register(() => ctx.sidebarRightTabs?.register(STATS_TAB), "cmc-usage: statistics tab type");
  register(() => ctx.slots?.inject("sidebar.right.pane.tab", () => ctx.slots?.register({
    name: "sidebar.right.pane.tab",
    key: STATS_TAB.id
  }, StatisticsTabBody)), "cmc-usage: statistics tab body");
  register(() => ctx.slots?.inject("sidebar.right.pane.tab.title", () => ctx.slots?.register({
    name: "sidebar.right.pane.tab.title",
    key: STATS_TAB.id
  }, () => /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { children: "\u7528\u91CF\u7EDF\u8BA1" }))), "cmc-usage: statistics tab title");
  register(() => ctx.slots?.inject("sidebar.footer.action", () => ctx.slots?.register({
    name: "sidebar.footer.action",
    id: "cmc-statistics",
    order: 29,
    inject: () => ({})
  }, () => /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", style: triggerStyle, onClick: openStats, children: "\u7528\u91CF\u7EDF\u8BA1" }))), "cmc-usage: statistics trigger");
  register(
    () => ctx.sidebarRightTabs?.register(quotaTabDefinition()),
    "cmc-usage: quota tab type"
  );
  register(
    () => ctx.slots?.inject("sidebar.right.pane.tab", () => ctx.slots?.register({
      name: "sidebar.right.pane.tab",
      key: QUOTA_TAB_ID
    }, QuotaTabBody)),
    "cmc-usage: quota tab body"
  );
  register(
    () => ctx.slots?.inject("sidebar.right.pane.tab.title", () => ctx.slots?.register({
      name: "sidebar.right.pane.tab.title",
      key: QUOTA_TAB_ID
    }, QuotaTabTitle)),
    "cmc-usage: quota tab title"
  );
  register(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return void 0;
    const onOpenRight = () => openQuotaTab(ctx);
    const onOpenPanel = (event) => {
      const raw = event.detail;
      if (raw?.kind === "statistics") openStats();
      if (raw?.kind === QUOTA_PANEL_KIND) {
        openQuotaRightPanel();
      }
    };
    window.addEventListener(QUOTA_OPEN_RIGHT_EVENT, onOpenRight);
    const offPanel = hostBus().onPanel(["statistics", QUOTA_PANEL_KIND], onOpenPanel);
    return () => {
      window.removeEventListener(QUOTA_OPEN_RIGHT_EVENT, onOpenRight);
      offPanel();
    };
  }, "cmc-usage: open relay");
}
var inject = ["slots", "sidebarRight", "sidebarRightTabs"];
var __cmcUsage = {
  usageGet,
  usageApi,
  normalizeQuota,
  errorText: errorText2,
  UsagePanel,
  QuotaTabBody,
  QuotaTabTitle,
  openQuotaTab,
  quotaTabDefinition,
  quotaPollDecision,
  POLL_INTERVAL_MS,
  POLL_MAX_ATTEMPTS,
  QUOTA_TAB_ID,
  QUOTA_TAB_KIND,
  QUOTA_TAB_TITLE,
  QUOTA_OPEN_RIGHT_EVENT,
  openQuotaRightPanel,
  QUOTA_PANEL_CSS
};

		return module.exports;
	}
});
