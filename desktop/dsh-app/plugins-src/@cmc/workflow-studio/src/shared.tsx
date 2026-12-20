// @cmc/workflow-studio — 公共基础：协议通道、样式、状态常量与跨卸载保留状态。
import { hostBus } from '../../../../host-bus';

export const react_jsx_runtime = require("react/jsx-runtime");
export const react = require("react");

// Load the upstream UI only when a run or an editor preview is shown.
export function RunGraph(props) {
  const { ZcodeRun } = require("./ZcodeRun");
  return <ZcodeRun {...props} />;
}

export const STATUS_LABELS = {
	idle: "待命", starting: "启动中", accepted: "已提交", submitted: "已提交",
	running: "执行中", waiting_approval: "等待确认", completed: "已完成", settled: "已完成",
	done: "已完成", failed: "失败", errored: "失败", error: "执行失败",
	stopped: "已停止", cancelled: "已停止", skipped: "未执行", interrupted: "已中断",
	pending: "待执行", queued: "等待中", uncertain: "待确认", unknown: "状态未知",
	succeeded: "成功", blocked: "已阻塞",
};
export const ACTIVE_RUN = new Set(["running", "waiting_approval"]);
export const LIST_POLL_MS = 15000;
export const DETAIL_POLL_MS = 3000;
export const REQUEST_TIMEOUT_MS = 10000;
export const RUNS_PER_WORKFLOW = 20;
// 逐工作流读 runs 时的并发上限：15s 轮询里不齐发 N 个请求压网关。
export const RUNS_CONCURRENCY = 3;

// 原生右侧面板页签类型（宿主 sidebar-right dock，kind 单例，与 @cmc/assistant 同形态）。
export const AUTOMATION_TAB_ID = "@cmc/workflow-studio/right";
export const AUTOMATION_TAB_KIND = "cmcAutomation";
export const AUTOMATION_TAB_TITLE = "自动化";
export const AUTOMATION_OPEN_RIGHT_EVENT = "cmc-workflow-studio:open-right";

// 页签被切换/卸载后恢复页签、选中与表单开合：模块级保留（与 @cmc/assistant 同策略）。
export const preservedState = {
  tab: "automations",
  selectedRunId: "",
  dagSelectedRunId: "",
  dagComposerOpen: false,
  dagComposerMounted: false,
  dagSeed: null,
  dagSeedNonce: 0,
  autoComposerOpen: false,
  autoComposerMounted: false,
  autoSeedTask: null,
  autoSeedNonce: 0,
  automationFilter: "all",
  scrollTop: 0,
  dagDraft: null,
  automationDraftKey: null,
  automationDraft: null,
  openTarget: null,
};
export function setPreservedOpenTarget(target) { preservedState.openTarget = target; }
export function consumePreservedOpenTarget() {
  const target = preservedState.openTarget;
  preservedState.openTarget = null;
  return target;
}
export function preservedAutomationTab() { return preservedState.tab; }

/** 右栏页签类型定义：只声明 id/kind/title，走宿主原生页签路径。 */
export function automationTabDefinition() {
	return { id: AUTOMATION_TAB_ID, kind: AUTOMATION_TAB_KIND, priority: "extension", title: () => AUTOMATION_TAB_TITLE };
}

/** 标题栏刷新图标（装饰，按钮 aria-label 给可达名）：与协作台标题栏完全一致的 SVG。 */
export function WfRefreshIcon() {
	return (0, react_jsx_runtime.jsxs)("svg", {
		width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2",
		strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false",
		children: [
			(0, react_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
			(0, react_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" }),
		],
	});
}

/** 面板容器样式：以协作台（@cmc/huddle RIGHT_PANEL_CSS）为唯一视觉标准照搬——标签导航、
 *  焦点、工作行与状态徽章的尺寸/主题变量与协作台一致（类名加 wf 前缀、根类 .cmc-workflow-studio-right
 *  局部作用域）；页签/图标钮额外加 !important 抵御宿主全局 button 样式覆盖。 */
export const AUTOMATION_PANEL_CSS = `
.cmc-workflow-studio-right { container-type: inline-size; container-name: cmc-workflow-studio-right; }
.cmc-workflow-studio-right button, .cmc-workflow-studio-right input, .cmc-workflow-studio-right select { min-height: 24px; }
.cmc-workflow-studio-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-workflow-studio-right [hidden] { display: none !important; }
.cmc-workflow-studio-right button:disabled { opacity: .55; cursor: not-allowed; }
.cmc-wf-icon-btn { display: inline-flex !important; align-items: center; justify-content: center; width: 28px !important; height: 28px !important; padding: 4px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)) !important; border-radius: 6px !important; background: transparent !important; box-shadow: none !important; color: inherit; flex: none; cursor: pointer; box-sizing: border-box; }
/* ---- 标签导航（协作台 .cmc-huddle-tabs 同规格：灰字、选中蓝字细下划线、透明无边框无阴影无圆角） ---- */
.cmc-wf-tabs { display: flex; flex-wrap: nowrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: thin; flex: none; min-width: 0; }
.cmc-wf-tabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-wf-tabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-wf-tabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb) !important; font-weight: 600; }
.cmc-wf-tabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-wf-tabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
/* ---- 工具条（协作台 .cmc-huddle-toolbar 同规格） ---- */
.cmc-wf-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; min-width: 0; }
/* ---- 工作行（协作台 .cmc-huddle-work-card 同规格：主题面板底、极细边、12px 圆角、全宽长行） ---- */
.cmc-wf-run-item { display: block; width: 100%; text-align: left; padding: 12px 14px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; box-sizing: border-box; min-width: 0; margin: 0 0 8px; }
.cmc-wf-run-item[aria-pressed="true"] { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)) !important; }
.cmc-wf-task { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; margin: 0 0 8px; box-sizing: border-box; min-width: 0; }
.cmc-wf-task-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.cmc-wf-actions { flex-wrap: wrap; }
.cmc-wf-run-detail { display: grid; grid-template-columns: minmax(0,1fr); gap: 12px; min-width: 0; }
.cmc-wf-saved-item { cursor: default; }
.cmc-wf-saved-item .cmc-zcode-run { margin-top: 12px; }
.cmc-wf-saved-item > div:last-child:not(.cmc-wf-task-actions) { margin-top: 6px; }
.cmc-wf-node[data-status="failed"], .cmc-wf-node[data-status="error"], .cmc-wf-node[data-status="errored"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 45%, transparent) !important; }
.cmc-wf-node[data-status="running"], .cmc-wf-node[data-status="waiting_approval"] { border-color: color-mix(in srgb, #bf8700 55%, transparent) !important; }
/* ---- 协作消息块（25818 .wf-collab-item 形态，底改主题面板色与工作行统一） ---- */
.cmc-wf-collab-item { display: grid; gap: 6px; min-width: 0; padding: 11px 12px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); }
.cmc-wf-msg-route { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; min-width: 0; }
.cmc-wf-msg-route b { color: inherit; font-weight: 600; overflow-wrap: anywhere; }
.cmc-wf-msg-route time { margin-inline-start: auto; font-variant-numeric: tabular-nums; }
.cmc-wf-collab-body { font-size: 13px; line-height: 1.65; min-width: 0; white-space: pre-wrap; }
/* ---- 状态徽章（协作台 .cmc-huddle-state 同规格：颜色 + 形状双重编码） ---- */
.cmc-wf-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-wf-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-wf-state[data-state="running"]::before, .cmc-wf-state[data-state="starting"]::before, .cmc-wf-state[data-state="queued"]::before, .cmc-wf-state[data-state="pending"]::before, .cmc-wf-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-wf-state[data-state="running"], .cmc-wf-state[data-state="completed"], .cmc-wf-state[data-state="settled"], .cmc-wf-state[data-state="ACTIVE"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-wf-state[data-state="completed"]::before, .cmc-wf-state[data-state="settled"]::before, .cmc-wf-state[data-state="succeeded"]::before, .cmc-wf-state[data-state="done"]::before, .cmc-wf-state[data-state="COMPLETED"]::before { content: "✓"; }
.cmc-wf-state[data-state="waiting_approval"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-wf-state[data-state="waiting_approval"]::before { content: "!"; }
.cmc-wf-state[data-state="failed"], .cmc-wf-state[data-state="error"], .cmc-wf-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-wf-state[data-state="failed"]::before, .cmc-wf-state[data-state="error"]::before, .cmc-wf-state[data-state="timeout"]::before { content: "×"; }
.cmc-wf-state[data-state="interrupted"]::before, .cmc-wf-state[data-state="cancelled"]::before, .cmc-wf-state[data-state="canceled"]::before { content: "■"; }
.cmc-workflow-studio-right div, .cmc-workflow-studio-right span, .cmc-workflow-studio-right p { overflow-wrap: anywhere; }
@container cmc-workflow-studio-right (max-width: 480px) {
  .cmc-wf-title-summary { display: none !important; }
  .cmc-wf-tabs { gap: 14px; }
  .cmc-wf-run-item, .cmc-wf-task { padding: 10px 12px !important; }
}
@container cmc-workflow-studio-right (min-width: 480px) {
  .cmc-wf-saved-item { display: flex !important; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .cmc-wf-saved-main { flex: 1 1 auto; min-width: 0; }
  .cmc-wf-saved-item .cmc-wf-task-actions { margin-top: 0; margin-inline-start: auto; flex: none; }
}
@container cmc-workflow-studio-right (min-width: 720px) {
  .cmc-wf-panel { min-width: 0; }
}
@media (pointer: coarse) {
  .cmc-wf-tabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
@media (forced-colors: active) {
  .cmc-wf-run-item, .cmc-wf-task, .cmc-wf-state { border: 1px solid CanvasText; }
  .cmc-wf-tabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-wf-tabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-workflow-studio-right :focus-visible { outline-color: Highlight; }
}
`;

/** 状态点配色：动作中蓝、等待琥珀、失败红、完成绿、其余灰；文字标签仍由状态名承担。 */
export function statusDotColor(status) {
	const s = str(status);
	if (["running", "starting", "queued", "accepted", "submitted", "ACTIVE"].includes(s)) return "#0969da";
	if (["waiting_approval", "pending", "uncertain", "blocked", "PAUSED"].includes(s)) return "#bf8700";
	if (["failed", "error", "errored"].includes(s)) return "#d1242f";
	if (["completed", "settled", "succeeded", "done", "COMPLETED"].includes(s)) return "#1a7f37";
	return "#6e7781";
}

/** 状态徽章（协作台 .cmc-huddle-state 同形态）：颜色+形状由 CSS 按 data-state 编码，文字照常可读。 */
export function statusIndicator(status, text?: string) {
	const label = text ?? statusLabel(status);
	return (0, react_jsx_runtime.jsx)("span", {
		className: "cmc-wf-state",
		"data-state": str(status) || "unknown",
		title: `状态：${label}`,
		"aria-label": `状态：${label}`,
		children: label,
	});
}

/** 经宿主原生导航开/聚焦右侧自动化页签；无 sidebarRight 时只记录并返回 false。 */
export function openAutomationRightTab(ctx) {
	try {
		if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
		ctx.sidebarRight.openTab(AUTOMATION_TAB_KIND);
		return true;
	} catch (error) {
		console.error("[cmc-workflow-studio] 打开右侧自动化页签失败：", error);
		return false;
	}
}

/** 打开右侧面板的窗口事件（页脚入口与 apply 中继共用）：只派发事件，apply 中继翻译成原生 openTab。 */
export function openAutomationRightPanel(detail?: unknown) {
	try {
		window.dispatchEvent(new CustomEvent(AUTOMATION_OPEN_RIGHT_EVENT, { detail }));
	} catch {}
}

/** apply 中继接住 cmc:open-panel：先按深链预置页签与目标，再经 open-right 打开原生页签（未挂载不丢）。 */
export function rememberAutomationOpenDetail(detail) {
	const tab = tabForOpenDetail(detail);
	preservedState.tab = tab;
	const target = normalizeWorkflowOpenDetail(detail);
	if (tab === "workflows" && (target.runId || target.workflowId)) {
		preservedState.openTarget = { workflowId: target.workflowId, runId: target.runId };
	} else {
		preservedState.openTarget = null;
	}
	return tab;
}

export const str = (v) => (typeof v === "string" ? v : "");
export const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function statusLabel(status) {
	return STATUS_LABELS[status] || status || "待确认";
}

export function timeText(value) {
	const raw = typeof value === "number" ? value : Date.parse(str(value));
	if (!Number.isFinite(raw) || raw <= 0) return "";
	const d = new Date(raw);
	if (Number.isNaN(d.getTime())) return "";
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function errorText(error) {
	const message = String(error?.message || error || "").trim();
	if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时/i.test(message)) {
		return "网关离线，暂时读不到数据";
	}
	return message ? message.slice(0, 200) : "读取失败";
}

export function withTimeout(promise, ms) {
	return Promise.race([
		promise,
		new Promise((_r, reject) => setTimeout(() => reject(new Error("网关请求超时")), ms)),
	]);
}

/** 有界并发地映射：同一时刻最多 concurrency 个 worker 在跑，结果保持输入顺序。worker 内部自行兜底失败。 */
export async function mapWithConcurrency(items, concurrency, worker) {
	const results = new Array(items.length);
	let next = 0;
	const lanes = Math.max(1, Math.min(concurrency || 1, items.length || 1));
	await Promise.all(Array.from({ length: lanes }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await worker(items[index], index);
		}
	}));
	return results;
}


/** cmc:open-panel 详情归一：无参数/坏形状都退回空目标（只开泛列表），runId 才是精确打开的开关。 */
export function normalizeWorkflowOpenDetail(detail) {
	if (!detail || typeof detail !== "object") return { workflowId: "", runId: "" };
	return { workflowId: str(detail.workflowId), runId: str(detail.runId) };
}

/** 同 @cmc/activity 的通道：桌面 bridge.api，浏览器同源 fetch + cmc.token。fullPath 已含 /api 前缀。 */
export async function gatewayApi(method, fullPath, body) {
	const bridge = (window as Window & { dshChat?: import('../../../../adapter/bridge').Bridge }).dshChat;
	if (bridge && typeof bridge.api === "function") {
		return body === undefined
			? bridge.api(method, fullPath)
			: bridge.api(method, fullPath, body);
	}
	const headers: Record<string, string> = {};
	try {
		const token = window.localStorage?.getItem("cmc.token") || "";
		if (token) headers.Authorization = "Bearer " + token;
	} catch {}
	const init: RequestInit = { method, headers, credentials: "same-origin" };
	if (body !== undefined) {
		headers["Content-Type"] = "application/json";
		init.body = JSON.stringify(body);
	}
	const response = await window.fetch(fullPath, init);
	let data = null;
	try { data = await response.json(); } catch {}
	if (!response.ok) {
		const message = typeof data?.error === "string" ? data.error : data?.error?.message;
		throw new Error(message || `请求失败（${response.status}）`);
	}
	return data;
}

export function studioApi(method, path, body?: unknown) {
	return gatewayApi(method, "/api/console-management/workflow-studio/" + path, body);
}

/** 定时任务直连网关 /api/automations（path 以 / 开头或为空，如 ""、"/targets?limit=60"、"/<id>/run"）。 */
export function automationApi(method, path, body?: unknown) {
	return gatewayApi(method, "/api/automations" + (path || ""), body);
}

/** cmc:open-panel 页签路由：带 workflowId/runId 强制工作流页签，显式 tab 优先其次，普通入口默认定时任务。 */
export function tabForOpenDetail(detail) {
	if (detail && typeof detail === "object") {
		if (str(detail.runId) || str(detail.workflowId)) return "workflows";
		if (detail.tab === "automations" || detail.tab === "workflows") return detail.tab;
	}
	return "automations";
}

export const styles = {
	trigger: {
		fontSize: "12px", padding: "2px 6px", borderRadius: "6px", border: "1px solid transparent",
		background: "transparent", cursor: "pointer", color: "inherit",
		display: "flex", width: "100%", boxSizing: "border-box", alignItems: "center", justifyContent: "flex-start", gap: "4px", textAlign: "left", whiteSpace: "nowrap",
	},
	dot: { width: "7px", height: "7px", borderRadius: "50%", background: "#3fb950", flex: "none" },
	badge: {
		minWidth: "16px", padding: "0 6px", borderRadius: "8px", fontSize: "12px", lineHeight: "18px",
		background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))", color: "inherit", textAlign: "center", flex: "none",
	},
	rightShell: {
		display: "flex", flexDirection: "column", height: "100%", minHeight: "0",
		overflowY: "hidden", overflowX: "hidden", boxSizing: "border-box",
		color: "inherit", padding: "0px", fontSize: "13px", lineHeight: "20px",
	},
	panelRoot: { display: "flex", flexDirection: "column", flex: "1", minHeight: "0", height: "100%", minWidth: "0" },
	topBar: {
		display: "flex", alignItems: "center", gap: "8px", padding: "8px 16px", flexWrap: "nowrap",
		overflow: "hidden", minWidth: "0", boxSizing: "border-box",
		borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))", flex: "none",
	},
	headTitle: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
	iconButton: {
		fontSize: "12px", padding: "4px", borderRadius: "6px", cursor: "pointer",
		border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
		background: "transparent", color: "inherit", flex: "none", lineHeight: "18px",
		display: "inline-flex", alignItems: "center", justifyContent: "center", width: "28px", height: "28px", boxSizing: "border-box",
	},
	scrollPane: {
		flex: "1 1 auto", minHeight: "0", overflowY: "auto", overflowX: "hidden", boxSizing: "border-box", minWidth: "0",
	},
	contentPad: { padding: "8px 16px", boxSizing: "border-box", minWidth: "0" },
	tabRow: {
		display: "flex", gap: "20px", padding: "0 16px", flexWrap: "nowrap",
		overflowX: "auto", overflowY: "hidden", scrollbarWidth: "thin",
		borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))", flex: "none", minWidth: "0",
	},
	tabButton: {
		fontSize: "13px", padding: "8px 2px 10px", borderRadius: "0", cursor: "pointer",
		border: "0", background: "transparent", color: "var(--dsw-alias-label-tertiary, inherit)",
		whiteSpace: "nowrap", lineHeight: "1.2", position: "relative", flex: "0 0 auto", margin: "0",
	},
	tabButtonActive: {
		color: "var(--dsw-alias-state-info-primary, #2563eb)", fontWeight: 600,
		background: "transparent", border: "0", borderRadius: "0", boxShadow: "none",
	},
	actionRow: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px", alignItems: "center" },
	row: {
		display: "block", width: "100%", textAlign: "left", cursor: "pointer",
		background: "transparent", border: "0", borderRadius: "6px", padding: "8px",
		color: "inherit", fontSize: "13px", lineHeight: "20px", boxSizing: "border-box", overflowWrap: "anywhere",
	},
	rowMeta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "18px", overflowWrap: "anywhere" },
	note: { color: "var(--dsw-alias-label-tertiary, inherit)", padding: "8px 2px" },
	error: { color: "var(--dsw-alias-state-error-primary, #d1242f)", padding: "8px 2px" },
	smallButton: {
		fontSize: "12px", padding: "4px 8px", borderRadius: "6px", cursor: "pointer",
		border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
		background: "transparent", color: "inherit", flex: "none", lineHeight: "18px",
	},
	sectionTitle: { fontWeight: 600, margin: "8px 2px 4px", fontSize: "13px", lineHeight: "20px" },
	detailBox: {
		marginTop: "8px", borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))", paddingTop: "8px", minWidth: "0",
	},
	barTrack: {
		height: "6px", borderRadius: "3px", background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))", overflow: "hidden", margin: "6px 0 2px",
	},
	barFill: { height: "100%", background: "#3fb950" },
	// 节点/审批块：与工作行同底同边，标题行在上、内容折叠在下。
	nodeRow: {
		display: "grid", gap: "8px", padding: "12px 14px", marginBottom: "8px",
		border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))", borderRadius: "12px",
		background: "var(--dsw-alias-fill-l1, Canvas)",
		minWidth: "0", overflowWrap: "anywhere", boxSizing: "border-box",
	},
	// 工作行（协作台 .cmc-huddle-work-card 同规格）：面板底、极细边、12px 圆角、全宽。
	runItem: {
		display: "block", width: "100%", textAlign: "left", padding: "12px 14px", margin: "0 0 8px",
		border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))", borderRadius: "12px",
		background: "var(--dsw-alias-fill-l1, Canvas)",
		color: "inherit", fontSize: "13px", lineHeight: "20px", boxSizing: "border-box", minWidth: "0",
	},
	runItemActive: {
		background: "color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))",
	},
	// 定时任务行卡片：与工作行同规格（块级全宽，动作行在元信息之下）。
	taskCard: {
		padding: "12px 14px", marginBottom: "8px",
		border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))", borderRadius: "12px",
		background: "var(--dsw-alias-fill-l1, Canvas)", minWidth: "0", overflowWrap: "anywhere", boxSizing: "border-box",
	},
	pre: { whiteSpace: "pre-wrap", wordBreak: "break-word", overflowWrap: "anywhere", margin: "4px 0", fontSize: "13px", lineHeight: "20px" },
	input: {
		display: "block", width: "100%", boxSizing: "border-box", margin: "4px 0 8px",
		padding: "6px 8px", borderRadius: "6px", border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
		background: "transparent", color: "inherit", fontSize: "13px", lineHeight: "20px", minHeight: "28px",
	},
	fieldLabel: { display: "block", fontWeight: 600, margin: "8px 0 0", fontSize: "13px", lineHeight: "20px" },
	fieldError: { color: "var(--dsw-alias-state-error-primary, #d1242f)", fontSize: "12px", lineHeight: "16px", margin: "2px 0 6px" },
	checkRow: { display: "flex", alignItems: "center", gap: "8px", margin: "4px 0", flexWrap: "wrap" },
	nodeFieldset: {
		border: "0", borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))",
		padding: "8px 0", margin: "8px 0", minWidth: "0",
	},
} as const;

export function progressBar(run) {
	const { done, total } = run.progress || { done: 0, total: 0 };
	if (!total) return null;
	const pct = Math.min(100, Math.round((done / total) * 100));
	return (0, react_jsx_runtime.jsxs)("div", {
		"aria-label": `进度 ${done}/${total}`, children: [
			(0, react_jsx_runtime.jsx)("div", { style: styles.barTrack, children: [
				(0, react_jsx_runtime.jsx)("div", { style: { ...styles.barFill, width: pct + "%" } }),
			] }),
			(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: `${done}/${total} 步${run.failedCount ? ` · ${run.failedCount} 步失败` : ""}` }),
		],
	});
}

export { hostBus };
