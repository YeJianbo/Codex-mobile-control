// @cmc/activity — 全局活动插件。
//
// 唯一界面是 DSH 原生右侧页签（kind cmcActivity，sidebarRightTabs）：页脚
// 「活动」入口与 cmc:open-panel{kind:'activity'} 只打开/聚焦这同一原生页签，
// 不再有左下角自制浮层；面板始终嵌入 DSH 原生可调宽侧栏，
// 选中与滚动不卸载保留。
// 页签内是工作行记录列表，视觉标准照搬协作台（@cmc/huddle RIGHT_PANEL_CSS/styles：
// 标题栏 15/600+灰色摘要+SVG 图标按钮、工具条筛选、工作行白底极细边圆角、状态 pill
// 双编码、灰色元信息；全部限定在 .cmc-activity-panel 作用域并走 --dsw-alias-* 变量）：
// 每个运行一条工作行（主标题、状态 pill+当前动作+时间、灰色元信息），展开行内按
// dl 明细与节点/协作消息/过程记录逐行显示；筛选只过滤已投影条目。会话类条目的
// 「打开会话」是显式按钮，不靠行点击盲跳。数据复用全局活动页（#activity）
// 已有的只读投影：网关 /api/console-management/activity（运行中摘要）、
// activity/detail（选中一条后才读节点/消息）、activity/peer-grant（跨项目
// 消息）。桌面端经 preload 的 dshChat.api 走 main 进程白名单，token 不进
// renderer；浏览器构建没有 bridge 时走同源 fetch + 已配对 token，不用
// Node/Electron API。网关离线只在本页签内提示，不弹全局通知。
//
// 本文件是手写的 client bundle（与已构建插件相同的 ModuleLoader 格式），
// canonical 副本在 plugins-src/@cmc/activity；prepare-assets 会把它拷进
// plugins-lib/@cmc__activity，当前构建下二者内容一致。任何失败只影响本
// 插件：apply 全程兜底，注册失败仅 console.error，不抛进 loader。
window.__ModuleLoader__.load({
	id: "@cmc/activity",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");

		const SOURCE_LABELS = { zcode: "ZCode", studio: "工作流", thread: "会话" };
		const STATUS_LABELS = {
			running: "执行中", waiting_approval: "等待确认", pending: "等待开始",
			completed: "已完成", failed: "失败", stopped: "已停止", cancelled: "已停止",
		};
		const NODE_STATUS = {
			running: "执行中", waiting_approval: "等待确认", completed: "已完成", failed: "失败",
			pending: "待执行", skipped: "未执行", queued: "等待中",
		};
		const POLL_MS = 15000;
		const REQUEST_TIMEOUT_MS = 10000;

		// 原生右侧面板页签类型（sidebar-right 原生 dock，kind 单例，与 @cmc/assistant 同形态）。
		const ACTIVITY_TAB_ID = "@cmc/activity/right";
		const ACTIVITY_TAB_KIND = "cmcActivity";
		const ACTIVITY_TAB_TITLE = "活动";
		const ACTIVITY_OPEN_RIGHT_EVENT = "cmc-activity:open-right";
		const OPEN_PANEL_EVENT = "cmc:open-panel";
		const ACTIVITY_PANEL_KIND = "activity";

		/** 与 #activity 页相同的载荷归一：只保留有 id 的条目，token 只报实测值。 */
		function normalizeActivity(payload) {
			const projects = Array.isArray(payload?.projects) ? payload.projects : [];
			return {
				projects: projects.map((group) => ({
					project: typeof group.project === "string" ? group.project : "",
					projectPath: typeof group.projectPath === "string" ? group.projectPath : "",
					entries: (Array.isArray(group.entries) ? group.entries : []).map((entry) => ({
						source: typeof entry.source === "string" ? entry.source : "",
						id: typeof entry.id === "string" ? entry.id : "",
						title: typeof entry.title === "string" ? entry.title : "",
						status: typeof entry.status === "string" ? entry.status : "",
						tokens: Number.isFinite(Number(entry.tokens)) && Number(entry.tokens) > 0 ? Number(entry.tokens) : null,
						current: typeof entry.current === "string" ? entry.current : "",
						model: typeof entry.model === "string" ? entry.model : "",
						actor: typeof entry.actor === "string" ? entry.actor : "",
						harness: typeof entry.harness === "string" ? entry.harness : "",
						peerAvailable: entry.peerAvailable === true,
						updatedAt: Number(entry.updatedAt) || 0,
						steps: entry.steps && typeof entry.steps === "object"
							? { done: Number(entry.steps.done) || 0, total: Number(entry.steps.total) || 0, running: Number(entry.steps.running) || 0, failed: Number(entry.steps.failed) || 0 }
							: null,
					})).filter((entry) => entry.id),
				})).filter((group) => group.entries.length),
				counts: payload?.counts && typeof payload.counts === "object" ? payload.counts : {},
				peerGrants: (Array.isArray(payload?.peerGrants) ? payload.peerGrants : [])
					.filter((grant) => grant && typeof grant.id === "string"),
				readAt: Number(payload?.readAt) || 0,
			};
		}

		function tokenText(value) {
			const number = Number(value);
			if (!Number.isFinite(number) || number <= 0) return "";
			if (number >= 1e8) return (number / 1e8).toFixed(1).replace(/\.0$/, "") + " 亿";
			if (number >= 1e4) return (number / 1e4).toFixed(1).replace(/\.0$/, "") + " 万";
			return String(Math.round(number));
		}

		function agoText(value) {
			const ms = Number(value);
			if (!Number.isFinite(ms) || ms <= 0) return "";
			const minutes = Math.floor((Date.now() - ms) / 60000);
			if (minutes < 1) return "刚刚";
			if (minutes < 60) return `${minutes} 分钟前`;
			const hours = Math.floor(minutes / 60);
			if (hours < 24) return `${hours} 小时前`;
			return `${Math.floor(hours / 24)} 天前`;
		}

		/** 记录行 meta 的绝对时间：同年 MM/DD HH:mm，和请求记录页的 time 格式同口径。 */
		function formatAbsTime(value) {
			const ms = Number(value);
			if (!Number.isFinite(ms) || ms <= 0) return "";
			const date = new Date(ms);
			if (Number.isNaN(date.getTime())) return "";
			return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
		}

		function errorText(error) {
			const message = String(error?.message || error || "").trim();
			if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时/i.test(message)) {
				return "网关离线，暂时读不到活动";
			}
			return message ? message.slice(0, 160) : "读取失败";
		}

		function withTimeout(promise, ms) {
			return Promise.race([
				promise,
				new Promise((_resolve, reject) => setTimeout(() => reject(new Error("网关请求超时")), ms)),
			]);
		}

		/**
		 * 只读活动查询。桌面：preload bridge（main 白名单代发，token 不进页面）；
		 * 浏览器：同源 fetch，已配对 token 只从本机存储读、只发给本站点。
		 */
		async function activityGet(path) {
			const bridge = window.dshChat;
			if (bridge && typeof bridge.api === "function") {
				return bridge.api("GET", "/api/console-management/" + path);
			}
			const headers = {};
			try {
				const token = window.localStorage?.getItem("cmc.token") || "";
				if (token) headers.Authorization = "Bearer " + token;
			} catch {}
			const response = await window.fetch("/api/console-management/" + path, { headers, credentials: "same-origin" });
			let data = null;
			try { data = await response.json(); } catch {}
			if (!response.ok) {
				const message = typeof data?.error === "string" ? data.error : data?.error?.message;
				throw new Error(message || `请求失败（${response.status}）`);
			}
			return data;
		}

		function statusLabel(status) {
			return STATUS_LABELS[status] || status || "";
		}

		/** 状态点配色：执行中绿、等待确认琥珀、失败红，其余中性灰；颜色只作辅助，文字label始终在旁。 */
		function statusDotColor(status) {
			if (status === "running") return "#3fb950";
			if (status === "waiting_approval") return "#bf8700";
			if (status === "failed") return "#d1242f";
			if (status === "completed") return "#57606a";
			return "#8a94a6";
		}

		/** 原生页签类型定义：只声明 kind/id/title，走 openTab 页签路径（kind 单例）。 */
		function activityTabDefinition() {
			return { id: ACTIVITY_TAB_ID, kind: ACTIVITY_TAB_KIND, priority: "extension", title: () => ACTIVITY_TAB_TITLE };
		}

		/** 经宿主原生导航开/聚焦右侧活动页签；无挂载会话时宿主 openTab 抛错，只记录并返回 false。 */
		function openActivityRightTab(ctx) {
			try {
				if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
				ctx.sidebarRight.openTab(ACTIVITY_TAB_KIND);
				return true;
			} catch (error) {
				console.error("[cmc-activity] 打开右侧活动页签失败：", error);
				return false;
			}
		}

		/** 打开右侧面板的窗口事件：页脚入口与 apply 的中继共用，翻译成原生 openTab。 */
		function openActivityRightPanel() {
			try {
				window.dispatchEvent(new CustomEvent(ACTIVITY_OPEN_RIGHT_EVENT));
			} catch { /* 无 DOM 环境忽略 */ }
		}

		/**
		 * 工作行/状态/工具条样式照搬 huddle（plugins-src/@cmc/huddle/src/client.tsx
		 * RIGHT_PANEL_CSS 与 styles）：work-card 主题面板底、1px 极细边、12px 圆角、
		 * 12px 14px 内边距，主标题 14px/600、状态 pill[data-state] 颜色+形状双编码、
		 * 动作行与灰色时间/元信息，空状态与 info 蓝焦点圈。全部限定在
		 * .cmc-activity-panel 作用域并走 --dsw-alias-* 主题变量；宿主全局 button
		 * 样式由 font:inherit + 各按钮显式规格覆盖。记录的展开交互（details +
		 * 行内 dl 明细）与筛选保留，仅渲染形态对齐协作台工作行。
		 */
		const ACTIVITY_PANEL_CSS = [
			".cmc-activity-right{container-type:inline-size;container-name:cmc-activity-right}",
			".cmc-activity-right button,.cmc-activity-right input,.cmc-activity-right select{min-height:24px}",
			".cmc-activity-panel :focus-visible{outline:2px solid var(--dsw-alias-state-info-primary,#2563eb);outline-offset:2px}",
			".cmc-activity-panel button{font:inherit}",
			".cmc-activity-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 16px 0;min-width:0}",
			".cmc-activity-work-card{display:block;width:100%;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;margin:0 0 8px;background:var(--dsw-alias-fill-l1,Canvas);color:inherit;font:inherit;font-size:13px;line-height:1.5;box-sizing:border-box;min-width:0}",
			".cmc-activity-work-card[open]{background:color-mix(in srgb,var(--dsw-alias-state-info-primary,#3b82f6) 12%,var(--dsw-alias-fill-l1,Canvas))}",
			".cmc-activity-work-card summary{display:block;cursor:pointer;list-style:none;min-width:0}",
			".cmc-activity-work-card summary::-webkit-details-marker{display:none}",
			".cmc-activity-work-model{position:relative;display:block;padding-left:18px;min-width:0}",
			".cmc-activity-work-model::before{position:absolute;left:0;top:1px;width:12px;height:18px;content:'›';font-size:17px;line-height:18px;text-align:center;color:var(--dsw-alias-label-tertiary,inherit);transition:transform .15s}",
			".cmc-activity-work-card[open] .cmc-activity-work-model::before{transform:rotate(90deg)}",
			".cmc-activity-work-title{display:block;margin:0;font-size:14px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}",
			".cmc-activity-work-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:6px;min-width:0}",
			".cmc-activity-work-progress{flex:1 1 150px;min-width:0;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}",
			".cmc-activity-work-time{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums;white-space:nowrap}",
			".cmc-activity-work-note{display:block;margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,inherit);overflow-wrap:anywhere}",
			".cmc-activity-state{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid transparent;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;white-space:nowrap;flex:none}",
			".cmc-activity-state::before{flex:none;font-weight:700;line-height:1}",
			".cmc-activity-state[data-state=\"running\"]::before,.cmc-activity-state[data-state=\"pending\"]::before,.cmc-activity-state[data-state=\"idle\"]::before{content:\"\";width:.5em;height:.5em;border-radius:50%;background:currentColor}",
			".cmc-activity-state[data-state=\"running\"],.cmc-activity-state[data-state=\"completed\"]{color:var(--dsw-alias-state-success-primary,#238636)}",
			".cmc-activity-state[data-state=\"completed\"]::before{content:\"✓\"}",
			".cmc-activity-state[data-state=\"waiting_approval\"]{color:#855300;border-color:color-mix(in srgb,#855300 40%,transparent);background:color-mix(in srgb,#855300 10%,transparent)}",
			".cmc-activity-state[data-state=\"waiting_approval\"]::before{content:\"!\"}",
			".cmc-activity-state[data-state=\"failed\"]{color:var(--dsw-alias-state-error-primary,#d1242f);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 8%,transparent)}",
			".cmc-activity-state[data-state=\"failed\"]::before{content:\"×\"}",
			".cmc-activity-state[data-state=\"stopped\"]::before,.cmc-activity-state[data-state=\"cancelled\"]::before{content:\"■\"}",
			".cmc-activity-panel .cmc-activity-section-title{font-weight:600;margin:16px 0 4px;font-size:12px;overflow-wrap:anywhere}",
			".cmc-activity-panel .cmc-activity-group:first-child .cmc-activity-section-title{margin-top:4px}",
			".cmc-activity-work-card dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:10px 0 0;padding:10px 0 4px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))}",
			"@container cmc-activity-right (min-width: 720px){.cmc-activity-panel .cmc-activity-work-card dl{grid-template-columns:repeat(3,minmax(0,1fr))}}",
			".cmc-activity-work-card dt{margin-bottom:4px;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".cmc-activity-work-card dd{margin:0;font-size:13px;overflow-wrap:anywhere}",
			".cmc-activity-detail{padding:4px 0 0;min-width:0}",
			".cmc-activity-empty{padding:32px 16px;color:var(--dsw-alias-label-tertiary,inherit);text-align:center;overflow-wrap:anywhere;font-size:13px}",
			".cmc-activity-empty strong{display:block;font-weight:600}",
			".cmc-activity-empty small{display:block;margin-top:4px;font-size:12px}",
			".cmc-activity-panel .request-records-list{contain:layout style}",
			".cmc-activity-panel .cmc-activity-work-card:nth-child(n+9){content-visibility:auto;contain-intrinsic-block-size:auto 96px}",
			"@container cmc-activity-right (max-width: 480px){.cmc-activity-panel .cmc-activity-summary{display:none !important}.cmc-activity-panel .cmc-activity-work-card{padding:10px 12px}}",
			"@media (prefers-reduced-motion: reduce){.cmc-activity-panel .cmc-activity-work-model::before{transition:none}}",
			"@media (forced-colors: active){.cmc-activity-panel .cmc-activity-work-card,.cmc-activity-panel .cmc-activity-state{border:1px solid CanvasText}.cmc-activity-panel :focus-visible{outline:2px solid Highlight;outline-offset:2px}}",
		].join("");


		const styles = {
			trigger: {
				fontSize: "12px", padding: "2px 6px", borderRadius: "6px", border: "1px solid transparent",
				background: "transparent", cursor: "pointer", color: "inherit",
				display: "flex", width: "100%", boxSizing: "border-box", alignItems: "center", justifyContent: "flex-start", gap: "4px", textAlign: "left", whiteSpace: "nowrap",
			},
			dot: { width: "7px", height: "7px", borderRadius: "50%", background: "#3fb950", flex: "none" },
			badge: {
				minWidth: "16px", padding: "0 4px", borderRadius: "8px", fontSize: "10px", lineHeight: "16px",
				background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))", color: "inherit", textAlign: "center", flex: "none",
			},
			rightShell: {
				width: "100%", height: "100%", minWidth: 0, minHeight: 0, boxSizing: "border-box",
				display: "flex", flexDirection: "column",
				background: "var(--dsw-alias-fill-l1, Canvas)", color: "inherit",
				fontSize: "13px", lineHeight: "20px",
			},
			panel: {
				display: "flex", flexDirection: "column", flex: "1", minHeight: 0, minWidth: 0, width: "100%",
				boxSizing: "border-box",
			},
			// 照搬 huddle topBar/headTitle/iconButton 规格（8px 16px、极细下边线、28px 描边图标按钮）。
			head: {
				display: "flex", alignItems: "center", gap: "8px", padding: "8px 16px", flexWrap: "nowrap",
				overflow: "hidden", minWidth: 0, boxSizing: "border-box",
				borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))", flex: "none",
			},
			headTitle: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
			iconButton: {
				fontSize: "12px", padding: "4px", borderRadius: "6px", cursor: "pointer",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
				background: "transparent", color: "inherit", flex: "none", lineHeight: "18px",
				display: "inline-flex", alignItems: "center", justifyContent: "center", width: "28px", height: "28px", boxSizing: "border-box",
			},
			input: {
				boxSizing: "border-box", margin: "4px 0 8px", padding: "4px 8px", borderRadius: "6px",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
				background: "transparent", color: "inherit", fontSize: "13px", lineHeight: "20px", minWidth: 0,
			},
			row: {
				display: "flex", gap: "8px", width: "100%", textAlign: "left", cursor: "pointer",
				background: "transparent", border: "0", borderRadius: "6px", padding: "8px",
				color: "inherit", fontSize: "13px", lineHeight: "20px", boxSizing: "border-box", minWidth: 0,
			},
			rowSelected: { background: "var(--dsw-alias-interactive-bg-hover, rgba(64,132,255,.14))" },
			rowDot: { width: "7px", height: "7px", borderRadius: "50%", flex: "none", marginTop: "6px" },
			rowTitle: { flex: "1", minWidth: 0, overflowWrap: "anywhere", fontWeight: 500 },
			rowStatus: { flex: "none", display: "inline-flex", alignItems: "center", gap: "4px" },
			rowMeta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "16px", overflowWrap: "anywhere" },
			note: { color: "var(--dsw-alias-label-tertiary, inherit)", padding: "8px 2px", fontSize: "12px" },
			error: { color: "var(--dsw-alias-state-error-primary, #d1242f)", padding: "8px 2px", fontSize: "12px", overflowWrap: "anywhere" },
			smallButton: {
				fontSize: "12px", padding: "4px 8px", borderRadius: "6px", cursor: "pointer",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
				background: "transparent", color: "inherit", flex: "none", lineHeight: "18px",
			},
			sectionTitle: { fontWeight: 600, margin: "16px 0 4px", fontSize: "12px", overflowWrap: "anywhere" },
			detailBox: { minWidth: 0 },
			eventRow: { display: "flex", gap: "8px", alignItems: "baseline", padding: "2px 0", minWidth: 0 },
		};

		function StatusDot(status) {
			return (0, react_jsx_runtime.jsx)("span", {
				style: { ...styles.rowDot, background: statusDotColor(status) },
				"aria-hidden": "true",
			});
		}

		/** 状态 pill（照搬 huddle .cmc-huddle-state：data-state 颜色+形状双编码，文字始终在旁）。 */
		function StatePill(state, text) {
			return (0, react_jsx_runtime.jsx)("span", {
				className: "cmc-activity-state",
				"data-state": state || "idle",
				children: text,
			});
		}

		/** 标题栏刷新图标（照搬 huddle HuddleRefreshIcon 路径，装饰，按钮 aria-label 给可达名）。 */
		function ActivityRefreshIcon() {
			return (0, react_jsx_runtime.jsxs)("svg", {
				width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
				strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false",
				children: [
					(0, react_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
					(0, react_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" }),
				],
			});
		}

		/**
		 * 工作行记录（照搬 huddle work-card 结构，details 展开行内明细）：
		 * 主标题 + 状态 pill/动作/时间行 + 灰色元信息行；detailSlot 为展开时的 dl 明细。
		 */
		function entryRecord(entry, isOpen, onToggle, onSummaryClick, detailSlot) {
			const tokens = tokenText(entry.tokens);
			const stepsText = entry.steps && entry.steps.total ? `${entry.steps.done}/${entry.steps.total} 步` : "";
			const actionText = entry.current ? "正在：" + entry.current : stepsText || entry.model || "";
			const note = [
				SOURCE_LABELS[entry.source] || entry.source || "",
				entry.actor || "",
				entry.harness || "",
				entry.current || entry.model ? entry.model || "" : "",
				entry.current ? stepsText : "",
				tokens ? `${tokens} token` : "",
			].filter(Boolean).join(" · ");
			return (0, react_jsx_runtime.jsxs)("details", {
				className: "cmc-activity-work-card",
				open: isOpen,
				onToggle,
				children: [
					(0, react_jsx_runtime.jsxs)("summary", {
						onClick: onSummaryClick,
						children: [
							(0, react_jsx_runtime.jsxs)("span", { className: "cmc-activity-work-model", children: [
								(0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-title", title: entry.title, children: entry.title || "—" }),
								(0, react_jsx_runtime.jsxs)("span", { className: "cmc-activity-work-meta", children: [
									entry.status ? StatePill(entry.status, statusLabel(entry.status)) : null,
									actionText ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-progress", title: actionText, children: actionText }) : null,
									entry.updatedAt ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-time", children: formatAbsTime(entry.updatedAt) }) : null,
								] }),
								note ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-note", title: note, children: note }) : null,
							] }),
						],
					}),
					detailSlot,
				],
			}, entry.source + ":" + entry.id);
		}

		/** 跨项目授权工作行：与运行行同一形态，展开显示协作消息。 */
		function grantRecord(grant, isOpen, onToggle, detailSlot) {
			const created = Date.parse(grant.createdAt || "");
			const title = `${grant.leftProject || "?"} ⇄ ${grant.rightProject || "?"}`;
			const note = Number.isFinite(created) && agoText(created) ? `创建于 ${agoText(created)}` : "";
			return (0, react_jsx_runtime.jsxs)("details", {
				className: "cmc-activity-work-card",
				open: isOpen,
				onToggle,
				children: [
					(0, react_jsx_runtime.jsxs)("summary", { children: [
						(0, react_jsx_runtime.jsxs)("span", { className: "cmc-activity-work-model", children: [
							(0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-title", title, children: title }),
							(0, react_jsx_runtime.jsxs)("span", { className: "cmc-activity-work-meta", children: [
								StatePill("idle", "跨项目"),
								(0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-progress", children: `上限 ${grant.maxMessages || 0} 条` }),
								Number.isFinite(created) ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-time", children: formatAbsTime(created) }) : null,
							] }),
							note ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-work-note", children: note }) : null,
						] }),
					] }),
					detailSlot,
				],
			}, "grant:" + grant.id);
		}

		/** dl 明细对（request-records.js value(label, content) 同形态）。 */
		function detailPair(label, value) {
			return (0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("dt", { children: label }),
				(0, react_jsx_runtime.jsx)("dd", { children: value }),
			] }, label);
		}

		/**
		 * 展开明细：顶部 dl 字段网格（状态/token/当前步/模型/执行者/harness/进度/更新时间/来源），
		 * 下方节点、协作消息、过程记录逐行；会话类条目的「打开会话」是显式按钮。
		 */
		function detailView(detail, entry, openSession) {
			if (!detail) return null;
			const tokens = tokenText(detail.tokens ?? entry?.tokens);
			const nodes = Array.isArray(detail.nodes) ? detail.nodes : [];
			const peers = Array.isArray(detail.peerMessages) ? detail.peerMessages : [];
			const events = Array.isArray(detail.events) ? detail.events : null;
			const steps = (detail.steps && detail.steps.total ? detail.steps : entry?.steps && entry.steps.total ? entry.steps : null);
			const updatedAt = Number(detail.updatedAt) || Number(entry?.updatedAt) || 0;
			const pairs = [
				["状态", statusLabel(detail.status || entry?.status)],
				["来源", SOURCE_LABELS[detail.source || entry?.source] || detail.source || entry?.source || ""],
				["Token", tokens ? `${tokens} token` : ""],
				["当前步", detail.current || entry?.current || ""],
				["模型", detail.model || entry?.model || ""],
				["执行者", detail.actor || entry?.actor || ""],
				["Harness", detail.harness || entry?.harness || ""],
				["进度", steps ? `${steps.done}/${steps.total} 步` : ""],
				["更新时间", updatedAt ? `${formatAbsTime(updatedAt)}${agoText(updatedAt) ? " · " + agoText(updatedAt) : ""}` : ""],
			].filter((pair) => pair[1]);
			return (0, react_jsx_runtime.jsxs)("div", { "aria-live": "polite", children: [
				(0, react_jsx_runtime.jsx)("dl", { children: pairs.map((pair) => detailPair(pair[0], pair[1])) }),
				(0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-detail", children: [
					detail.source === "thread" ? (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", justifyContent: "flex-end", marginBottom: "4px" }, children: [
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", style: styles.smallButton, onClick: () => openSession(detail.id || entry?.id), children: "打开会话",
						}),
					] }) : null,
					nodes.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsxs)("div", { style: styles.sectionTitle, children: ["节点", (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${nodes.length}` })] }),
						(0, react_jsx_runtime.jsx)("ul", { style: { padding: 0, margin: "4px 0", listStyle: "none" }, children: nodes.map((node) => (
							(0, react_jsx_runtime.jsxs)("li", { style: styles.eventRow, children: [
								(0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowDot, marginTop: "6px", background: statusDotColor(node.status) }, "aria-hidden": "true" }),
								(0, react_jsx_runtime.jsxs)("span", { style: { flex: "1", minWidth: 0, overflowWrap: "anywhere" }, children: [
									(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: `${NODE_STATUS[node.status] || node.status} ` }),
									(0, react_jsx_runtime.jsx)("span", { children: node.title || "" }),
									node.model ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` · ${node.model}` }) : null,
									node.activity ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` — ${node.activity}` }) : null,
								] }),
							] }, node.id || node.title)
						)) }),
					] }) : null,
					peers.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsxs)("div", { style: styles.sectionTitle, children: ["协作消息", (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${peers.length}` })] }),
						peers.map((message) => (
							(0, react_jsx_runtime.jsxs)("div", { style: { padding: "4px 0", minWidth: 0 }, children: [
								(0, react_jsx_runtime.jsxs)("span", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
									(0, react_jsx_runtime.jsx)("b", { children: message.fromName || message.from || "" }),
									(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "→" }),
									(0, react_jsx_runtime.jsx)("b", { children: message.toName || message.to || "" }),
									(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: agoText(Date.parse(message.createdAt || "")) }),
								] }),
								(0, react_jsx_runtime.jsx)("span", { style: { display: "block", overflowWrap: "anywhere" }, children: message.text || "" }),
							] }, message.id || message.text)
						)),
					] }) : detail.source === "thread" ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无协作消息" }) : null,
					events?.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsxs)("div", { style: styles.sectionTitle, children: ["过程记录", (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${events.length} 条` })] }),
						events.map((event, index) => (
							(0, react_jsx_runtime.jsxs)("div", { style: styles.eventRow, children: [
								(0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowDot, background: "#8a94a6" }, "aria-hidden": "true" }),
								event.kind ? (0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowMeta, flex: "none" }, children: event.kind }) : null,
								(0, react_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: 0, overflowWrap: "anywhere" }, children: event.text || "" }),
								event.at ? (0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowMeta, flex: "none" }, children: agoText(Number(event.at)) }) : null,
							] }, index)
						)),
					] }) : null,
				] }),
			] });
		}

		/** 跨项目授权展开明细：dl 字段 + 协作消息逐行（无消息时明示）。 */
		function grantDetailView(grant, grantMessages) {
			const created = Date.parse(grant.createdAt || "");
			const pairs = [
				["左项目", grant.leftProject || "?"],
				["右项目", grant.rightProject || "?"],
				["消息上限", `${grant.maxMessages || 0} 条`],
				["创建时间", Number.isFinite(created) ? `${formatAbsTime(created)}${agoText(created) ? " · " + agoText(created) : ""}` : ""],
			].filter((pair) => pair[1]);
			return (0, react_jsx_runtime.jsxs)("div", { "aria-live": "polite", children: [
				(0, react_jsx_runtime.jsx)("dl", { children: pairs.map((pair) => detailPair(pair[0], pair[1])) }),
				(0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-detail", children: [
					grantMessages == null ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取协作消息…" })
					: grantMessages.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsxs)("div", { style: styles.sectionTitle, children: ["协作消息", (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${grantMessages.length} 条` })] }),
						grantMessages.map((message, index) => (
							(0, react_jsx_runtime.jsxs)("div", { style: styles.eventRow, children: [
								(0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowDot, background: "#8a94a6" }, "aria-hidden": "true" }),
								message.kind ? (0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowMeta, flex: "none" }, children: message.kind }) : null,
								(0, react_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: 0, overflowWrap: "anywhere" }, children: message.text || "" }),
								message.at ? (0, react_jsx_runtime.jsx)("span", { style: { ...styles.rowMeta, flex: "none" }, children: agoText(Number(message.at)) }) : null,
							] }, index)
						)),
					] }) : (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无协作消息" }),
				] }),
			] });
		}

		/**
		 * 右侧活动记录正文：紧凑标题栏 + 筛选栏（状态/来源/搜索，本地过滤已投影条目）+
		 * 按项目分组的记录行，展开行内显示 dl 明细与节点/协作消息/过程。
		 */
		function ActivityPanel(props) {
			const active = props?.active !== false;
			const [summary, setSummary] = react.useState(null);
			const [error, setError] = react.useState("");
			const [openKey, setOpenKey] = react.useState("");
			const [detailKey, setDetailKey] = react.useState("");
			const [detail, setDetail] = react.useState(null);
			const [detailError, setDetailError] = react.useState("");
			const [grantMessages, setGrantMessages] = react.useState(null);
			const [statusFilter, setStatusFilter] = react.useState("");
			const [sourceFilter, setSourceFilter] = react.useState("");
			const [query, setQuery] = react.useState("");
			const ticketRef = react.useRef(0);
			const detailTicketRef = react.useRef(0);

			const load = react.useCallback(async (keep) => {
				const ticket = ++ticketRef.current;
				try {
					const payload = await withTimeout(activityGet("activity"), REQUEST_TIMEOUT_MS);
					if (ticket !== ticketRef.current) return;
					setSummary(normalizeActivity(payload));
					setError("");
				} catch (loadError) {
					if (ticket !== ticketRef.current) return;
					// 离线提示只落在页签里；徽标保持上次的值，不弹全局通知。
					setError(errorText(loadError));
					if (!keep) setSummary(null);
				}
			}, []);

			// 挂载时读一次；页签活动期间增量轮询，切回标签页时补读一次。
			react.useEffect(() => { void load(false); }, [load]);
			react.useEffect(() => {
				if (!active) return undefined;
				const timer = setInterval(() => { if (!document.hidden) void load(true); }, POLL_MS);
				const onVisible = () => { if (!document.hidden) void load(true); };
				document.addEventListener("visibilitychange", onVisible);
				return () => {
					clearInterval(timer);
					document.removeEventListener("visibilitychange", onVisible);
				};
			}, [active, load]);

			const openSession = (id) => {
				window.dispatchEvent(new CustomEvent("cmc:open-session", {
					detail: { sessionId: id, requestId: "cmc-activity-" + Date.now() },
				}));
			};
			const loadEntryDetail = async (entry) => {
				const ticket = ++detailTicketRef.current;
				const key = entry.source + ":" + entry.id;
				setDetailKey(key);
				setDetail(null);
				setDetailError("");
				setGrantMessages(null);
				try {
					const payload = await withTimeout(
						activityGet("activity/detail?source=" + encodeURIComponent(entry.source) + "&id=" + encodeURIComponent(entry.id)),
						REQUEST_TIMEOUT_MS,
					);
					if (ticket === detailTicketRef.current) setDetail(payload && typeof payload === "object" ? { ...payload, title: payload.title || entry.title } : null);
				} catch (detailLoadError) {
					if (ticket === detailTicketRef.current) setDetailError(errorText(detailLoadError));
				}
			};

			// 无协作通道的会话行：点标题直接打开会话（阻止 details 展开），与原行点击行为一致。
			const entrySummaryClick = (entry) => (event) => {
				if (entry.source === "thread" && !entry.peerAvailable) {
					event.preventDefault();
					openSession(entry.id);
				}
			};
			const entryToggle = (entry) => (event) => {
				const key = entry.source + ":" + entry.id;
				if (event.currentTarget.open) {
					setOpenKey(key);
					void loadEntryDetail(entry);
				} else {
					setOpenKey("");
				}
			};
			const grantToggle = (grant) => (event) => {
				if (event.currentTarget.open) {
					setOpenKey("grant:" + grant.id);
					void loadGrantMessages(grant);
				} else {
					setOpenKey("");
				}
			};

			const loadGrantMessages = async (grant) => {
				const ticket = ++detailTicketRef.current;
				setDetailKey("grant:" + grant.id);
				setDetail(null);
				setDetailError("");
				setGrantMessages(null);
				try {
					const payload = await withTimeout(
						activityGet("activity/peer-grant?grantId=" + encodeURIComponent(grant.id)),
						REQUEST_TIMEOUT_MS,
					);
					if (ticket !== detailTicketRef.current) return;
					const label = (taskId) => taskId === grant.leftTaskId ? grant.leftProject : taskId === grant.rightTaskId ? grant.rightProject : "";
					setGrantMessages((Array.isArray(payload?.messages) ? payload.messages : []).map((row) => ({
						kind: [row.fromName || label(row.from), row.toName || label(row.to)].filter(Boolean).join(" → "),
						text: row.text || "",
						at: Date.parse(row.createdAt || "") || null,
					})));
				} catch (grantLoadError) {
					if (ticket === detailTicketRef.current) setDetailError(errorText(grantLoadError));
				}
			};

			const running = summary
				? summary.projects.reduce((sum, group) => sum + group.entries.length, 0)
				: 0;

			// 筛选只过滤已投影条目（不发新请求）：状态、来源、标题/当前步/模型等关键词。
			const needle = query.trim().toLowerCase();
			const matchesEntry = (entry, group) => {
				if (statusFilter && entry.status !== statusFilter) return false;
				if (sourceFilter && entry.source !== sourceFilter) return false;
				if (!needle) return true;
				const haystack = [entry.title, entry.current, entry.actor, entry.model, entry.harness, group?.project || "", group?.projectPath || ""].join(" ").toLowerCase();
				return haystack.includes(needle);
			};
			const allEntries = summary ? summary.projects.flatMap((group) => group.entries) : [];
			const statusOptions = ["running", "waiting_approval", "pending", "completed", "failed", "stopped", "cancelled"]
				.filter((status) => allEntries.some((entry) => entry.status === status));
			const sourceOptions = ["zcode", "studio", "thread"]
				.filter((source) => allEntries.some((entry) => entry.source === source));
			const filteredProjects = summary
				? summary.projects.map((group) => ({ ...group, entries: group.entries.filter((entry) => matchesEntry(entry, group)) })).filter((group) => group.entries.length)
				: [];
			const visibleCount = filteredProjects.reduce((sum, group) => sum + group.entries.length, 0);
			const filteredGrants = summary && !sourceFilter && !statusFilter
				? summary.peerGrants.filter((grant) => !needle || `${grant.leftProject || ""} ${grant.rightProject || ""}`.toLowerCase().includes(needle))
				: [];
			const hasFilter = Boolean(statusFilter || sourceFilter || needle);

			const entryDetailSlot = (entry) => {
				const key = entry.source + ":" + entry.id;
				if (openKey !== key) return null;
				if (detailKey !== key) return (0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-detail", children: (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取详情…" }) });
				if (detailError) return (0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-detail", children: (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError }) });
				if (!detail) return (0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-detail", children: (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取详情…" }) });
				return detailView(detail, entry, openSession);
			};
			const grantDetailSlot = (grant) => {
				const key = "grant:" + grant.id;
				if (openKey !== key) return null;
				if (detailKey !== key) return (0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-detail", children: (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取协作消息…" }) });
				if (detailError) return (0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-detail", children: (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError }) });
				return grantDetailView(grant, grantMessages);
			};

			const listBody = error && !summary ? (0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }),
				(0, react_jsx_runtime.jsx)("button", {
					type: "button",
					style: styles.smallButton,
					onClick: () => void load(false),
					children: "重新读取",
				}),
			] }) : !summary ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取活动…" })
			: (0, react_jsx_runtime.jsxs)("div", { children: [
				error ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }) : null,
				filteredProjects.map((group) => (0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-group", children: [
					(0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-section-title", children: [
						group.project || group.projectPath,
						(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` · ${group.entries.length}` }),
					] }),
					group.entries.map((entry) => entryRecord(
						entry,
						openKey === entry.source + ":" + entry.id,
						entryToggle(entry),
						entrySummaryClick(entry),
						entryDetailSlot(entry),
					)),
				] }, group.projectPath || group.project)),
				!visibleCount && !filteredGrants.length ? (hasFilter
					? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-empty", children: [
						(0, react_jsx_runtime.jsx)("strong", { children: "没有符合当前筛选的活动" }),
						(0, react_jsx_runtime.jsx)("small", { children: "换个筛选条件，或清空搜索再试" }),
					] })
					: (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "现在没有在跑的运行。" })) : null,
				filteredGrants.length ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-group", children: [
					(0, react_jsx_runtime.jsx)("div", { className: "cmc-activity-section-title", children: "跨项目" }),
					filteredGrants.map((grant) => grantRecord(
						grant,
						openKey === "grant:" + grant.id,
						grantToggle(grant),
						grantDetailSlot(grant),
					)),
				] }) : null,
			] });

			// 工具条（照搬 huddle toolbar/input 规格）：状态/来源下拉 + 搜索框，名称走 aria-label。
			const filtersBar = summary ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-activity-toolbar", children: [
				(0, react_jsx_runtime.jsxs)("select", {
					"aria-label": "状态筛选",
					style: { ...styles.input, margin: 0 },
					value: statusFilter,
					onChange: (event) => setStatusFilter(event.target.value),
					children: [
						(0, react_jsx_runtime.jsx)("option", { value: "", children: "全部状态" }),
						statusOptions.map((status) => (0, react_jsx_runtime.jsx)("option", { value: status, children: statusLabel(status) }, status)),
					],
				}),
				(0, react_jsx_runtime.jsxs)("select", {
					"aria-label": "来源筛选",
					style: { ...styles.input, margin: 0 },
					value: sourceFilter,
					onChange: (event) => setSourceFilter(event.target.value),
					children: [
						(0, react_jsx_runtime.jsx)("option", { value: "", children: "全部来源" }),
						sourceOptions.map((source) => (0, react_jsx_runtime.jsx)("option", { value: source, children: SOURCE_LABELS[source] || source }, source)),
					],
				}),
				(0, react_jsx_runtime.jsx)("input", {
					type: "search",
					style: { ...styles.input, margin: 0, flex: "1 1 160px", minWidth: 0 },
					value: query,
					placeholder: "搜索标题、模型或当前步",
					"aria-label": "搜索活动",
					onChange: (event) => setQuery(event.target.value),
				}),
			] }) : null;

			return (0, react_jsx_runtime.jsxs)("div", {
				className: "cmc-activity-panel",
				style: styles.panel,
				children: [
					(0, react_jsx_runtime.jsxs)("div", { style: styles.head, children: [
						(0, react_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "活动" }),
						running ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-activity-summary", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: `${running} 个在跑` }) : null,
						(0, react_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: styles.iconButton,
							"aria-label": "刷新活动",
							title: "刷新活动",
							onClick: () => void load(false),
							children: ActivityRefreshIcon(),
						}),
					] }),
					filtersBar,
					(0, react_jsx_runtime.jsx)("div", {
						className: "request-records-list",
						style: { flex: "1", minHeight: 0, minWidth: 0, overflowY: "auto", padding: "8px 16px", boxSizing: "border-box" },
						children: listBody,
					}),
				],
			});
		}

		/** 页脚入口（sidebar.footer.action）：只打开原生右侧页签；计数徽标挂载时读一次近况。 */
		function ActivityTrigger() {
			const [running, setRunning] = react.useState(0);
			react.useEffect(() => {
				let cancelled = false;
				withTimeout(activityGet("activity"), REQUEST_TIMEOUT_MS)
					.then((payload) => {
						if (cancelled) return;
						const normalized = normalizeActivity(payload);
						setRunning(normalized.projects.reduce((sum, group) => sum + group.entries.length, 0));
					})
					.catch(() => { /* 徽标保持原值，离线只在页签内提示 */ });
				return () => { cancelled = true; };
			}, []);
			return (0, react_jsx_runtime.jsxs)("button", {
				type: "button",
				style: styles.trigger,
				title: "活动",
				"aria-label": "活动",
				onClick: () => openActivityRightPanel(),
				children: [
					running > 0 ? (0, react_jsx_runtime.jsx)("span", { style: styles.dot, "aria-hidden": "true" }) : null,
					(0, react_jsx_runtime.jsx)("span", { children: "活动" }),
					running > 0 ? (0, react_jsx_runtime.jsx)("span", { style: styles.badge, children: running }) : null,
				],
			});
		}

		/**
		 * 原生右侧面板外壳（sidebar-right 原生页签，唯一界面）：
		 * 面板始终嵌入宿主原生可调宽侧栏，组件不卸载、选中与滚动原样保留。
		 * 所有入口都经 open-right 打开/聚焦这个原生页签，不打开任何新窗口、不抢焦点。
		 */
		function ActivityRightBody(props) {
			const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : undefined;
			const tabActive = tabInfo?.tab?.visible !== false;

			return (0, react_jsx_runtime.jsxs)("div", {
				className: "cmc-activity-right",
				style: styles.rightShell,
				children: [
					(0, react_jsx_runtime.jsx)("style", { children: ACTIVITY_PANEL_CSS }),
					(0, react_jsx_runtime.jsx)(ActivityPanel, { active: tabActive }),
				],
			});
		}

		/** 页签标题：静态「活动」（与页签类型定义一致，插槽缺失时宿主回退到页签记录标题）。 */
		function ActivityRightTabTitle() {
			return (0, react_jsx_runtime.jsx)("span", { children: ACTIVITY_TAB_TITLE });
		}

		function apply(ctx) {
			try {
				ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
					name: "sidebar.footer.action",
					id: "cmc-activity",
					order: 40,
					inject: () => ({}),
				}, ActivityTrigger));
			} catch (error) {
				console.error("[cmc-activity] 注册失败：", error);
			}
			try {
				if (typeof ctx?.sidebarRightTabs?.register === "function") ctx.sidebarRightTabs.register(activityTabDefinition());
			} catch (error) {
				console.error("[cmc-activity] 右侧页签类型注册失败：", error);
			}
			try {
				ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
					name: "sidebar.right.pane.tab",
					key: ACTIVITY_TAB_ID,
				}, ActivityRightBody));
			} catch (error) {
				console.error("[cmc-activity] 右侧面板正文注册失败：", error);
			}
			try {
				ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
					name: "sidebar.right.pane.tab.title",
					key: ACTIVITY_TAB_ID,
				}, ActivityRightTabTitle));
			} catch (error) {
				console.error("[cmc-activity] 右侧面板标题注册失败：", error);
			}
			try {
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
					const onOpenRight = (event) => {
						void event;
						openActivityRightTab(ctx);
					};
					const onOpenPanel = (event) => {
						const raw = event?.detail;
						if (raw?.kind === ACTIVITY_PANEL_KIND) {
							openActivityRightPanel();
						}
					};
					window.addEventListener(ACTIVITY_OPEN_RIGHT_EVENT, onOpenRight);
					window.addEventListener(OPEN_PANEL_EVENT, onOpenPanel);
				}
			} catch (error) {
				console.error("[cmc-activity] 右侧面板入口注册失败：", error);
			}
		}

		exports.apply = apply;
		exports.inject = ["slots", "sidebarRight", "sidebarRightTabs"];
		// 供无头 mock 验证读取（活动查询/归一/组件/页签接线），正常运行时不使用。
		exports.__cmcActivity = {
			activityGet, normalizeActivity, errorText, formatAbsTime, entryRecord, grantRecord, detailView, grantDetailView,
			ActivityRefreshIcon, StatePill,
			ActivityPanel, ActivityTrigger,
			ActivityRightBody, ActivityRightTabTitle, activityTabDefinition,
			openActivityRightTab, openActivityRightPanel, ACTIVITY_PANEL_CSS,
			ACTIVITY_TAB_ID, ACTIVITY_TAB_KIND, ACTIVITY_TAB_TITLE, ACTIVITY_OPEN_RIGHT_EVENT,
		};
		return module.exports;
	}
});
