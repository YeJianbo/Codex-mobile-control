// @cmc/workflow-studio — 定时任务（自动化）模块（调度解析、草稿校验、编辑表单与列表）。
import {
  react, react_jsx_runtime, preservedState,
  str, num, statusIndicator, timeText, styles,
} from './shared';

export const AUTO_FREQUENCIES = ["ONCE", "MINUTELY", "HOURLY", "DAILY", "WEEKLY"];
export const AUTO_FREQ_LABELS = { ONCE: "一次性", MINUTELY: "每分钟", HOURLY: "每小时", DAILY: "每天", WEEKLY: "每周" };
export const AUTO_WEEKDAYS = [
	{ code: "MO", label: "周一" }, { code: "TU", label: "周二" }, { code: "WE", label: "周三" },
	{ code: "TH", label: "周四" }, { code: "FR", label: "周五" }, { code: "SA", label: "周六" }, { code: "SU", label: "周日" },
];
export const AUTO_DAY_ORDER = AUTO_WEEKDAYS.map((d) => d.code);

type RecurringSlot = { frequency: string; interval: number; hour?: number; minute?: number; days?: string[] };
type AutomationChanges = {
  name?: string; prompt?: string; threadId?: string; status?: string;
  model?: string; effort?: string; schedule?: ReturnType<typeof scheduleFromFields> | null;
};

export function orderedAutoDays(days) {
	const set = new Set((Array.isArray(days) ? days : []).filter((d) => AUTO_DAY_ORDER.includes(d)));
	return AUTO_DAY_ORDER.filter((d) => set.has(d));
}

/** 服务端 schedule 对象归一：形状与 automationScheduleSchema 对齐，不合规返回 null（按复杂调度保留原样）。 */
export function normalizeAutomationSchedule(schedule) {
	if (!schedule || typeof schedule !== "object") return null;
	const frequency = str(schedule.frequency);
	if (!AUTO_FREQUENCIES.includes(frequency)) return null;
	const interval = Number(schedule.interval);
	if (frequency === "ONCE") {
		const at = Number(schedule.at);
		if (interval !== 1 || !Number.isFinite(at) || at <= 0) return null;
		if (schedule.hour !== undefined || schedule.minute !== undefined || schedule.days !== undefined) return null;
		return { frequency, interval: 1, at };
	}
	if (!Number.isInteger(interval) || interval < 1 || interval > 10080) return null;
	if (schedule.at !== undefined) return null;
	const hasHour = schedule.hour !== undefined && schedule.hour !== null;
	const hasMinute = schedule.minute !== undefined && schedule.minute !== null;
	if (hasHour !== hasMinute) return null;
	const calendar = frequency === "DAILY" || frequency === "WEEKLY";
	if (!calendar && (hasHour || schedule.days !== undefined)) return null;
	if (schedule.days !== undefined && frequency !== "WEEKLY") return null;
	const out: RecurringSlot = { frequency, interval };
	if (hasHour) {
		const hour = Number(schedule.hour), minute = Number(schedule.minute);
		if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
		out.hour = hour; out.minute = minute;
	}
	if (frequency === "WEEKLY") {
		const days = orderedAutoDays(schedule.days);
		if (hasHour && !days.length) return null;
		if (days.length) out.days = days;
	}
	return out;
}

/** rrule 解析：只认 automationRule 产出的简单形状；原生 cron/带 UNTIL、COUNT、BYMONTHDAY 等复杂规则返回 null（编辑不覆盖）。 */
export function parseAutomationRrule(rrule) {
	const raw = str(rrule).trim().replace(/^RRULE:/i, "");
	if (!raw) return null;
	const once = /^ONCE=(.+)$/i.exec(raw);
	if (once) {
		const at = Date.parse(once[1].trim());
		return Number.isFinite(at) && at > 0 ? { frequency: "ONCE", interval: 1, at } : null;
	}
	const parts: Record<string, string> = {};
	for (const segment of raw.split(";")) {
		const eq = segment.indexOf("=");
		if (eq <= 0) return null;
		const key = segment.slice(0, eq).trim().toUpperCase();
		const value = segment.slice(eq + 1).trim();
		if (!["FREQ", "INTERVAL", "BYDAY", "BYHOUR", "BYMINUTE", "BYSECOND"].includes(key) || parts[key] !== undefined || !value) return null;
		parts[key] = value;
	}
	if (!AUTO_FREQUENCIES.includes(parts.FREQ) || parts.FREQ === "ONCE") return null;
	if (parts.BYSECOND !== undefined && parts.BYSECOND !== "0") return null;
	const singleInt = (value, min, max) => {
		if (!/^\d+$/.test(value)) return null;
		const n = Number(value);
		return n >= min && n <= max ? n : null;
	};
	const hour = parts.BYHOUR !== undefined ? singleInt(parts.BYHOUR, 0, 23) : undefined;
	const minute = parts.BYMINUTE !== undefined ? singleInt(parts.BYMINUTE, 0, 59) : undefined;
	if ((parts.BYHOUR !== undefined && hour === null) || (parts.BYMINUTE !== undefined && minute === null)) return null;
	if ((hour === undefined) !== (minute === undefined)) return null;
	let days;
	if (parts.BYDAY !== undefined) {
		const codes = parts.BYDAY.split(",").map((d) => d.trim().toUpperCase());
		if (!codes.length || codes.some((d) => !AUTO_DAY_ORDER.includes(d))) return null;
		days = orderedAutoDays(codes);
	}
	if (["MINUTELY", "HOURLY"].includes(parts.FREQ) && (hour !== undefined || days)) return null;
	if (parts.FREQ === "DAILY" && days) return null;
	if (parts.FREQ === "WEEKLY" && hour !== undefined && !days?.length) return null;
	return normalizeAutomationSchedule({
		frequency: parts.FREQ,
		interval: parts.INTERVAL !== undefined ? Number(parts.INTERVAL) : 1,
		...(hour !== undefined ? { hour, minute } : {}),
		...(days ? { days } : {}),
	});
}

export function automationTimeText(schedule) {
	if (!schedule) return "";
	if (schedule.hour === undefined) return "";
	return String(schedule.hour).padStart(2, "0") + ":" + String(schedule.minute).padStart(2, "0");
}

export function scheduleTextFor(task) {
	const schedule = task?.schedule;
	if (!schedule) return str(task?.rrule) || "调度未知";
	if (schedule.frequency === "ONCE") return "一次性 " + (timeText(schedule.at) || "");
	if (schedule.frequency === "MINUTELY") return schedule.interval === 1 ? "每分钟" : `每 ${schedule.interval} 分钟`;
	if (schedule.frequency === "HOURLY") return schedule.interval === 1 ? "每小时" : `每 ${schedule.interval} 小时`;
	const time = automationTimeText(schedule);
	if (schedule.frequency === "DAILY") return (schedule.interval === 1 ? "每天" : `每 ${schedule.interval} 天`) + (time ? " " + time : "");
	const dayLabels = orderedAutoDays(schedule.days).map((code) => AUTO_WEEKDAYS.find((d) => d.code === code)?.label || code).join("、");
	return `${schedule.interval === 1 ? "每周" : `每 ${schedule.interval} 周`}${dayLabels ? " " + dayLabels : ""}${time ? " " + time : ""}`;
}

export function localInputValue(ms) {
	const d = new Date(Number(ms));
	if (Number.isNaN(d.getTime())) return "";
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 编辑表单字段 -> schedule 对象；任一字段不完整返回 null（由 validateAutomationDraft 报错）。 */
export function scheduleFromFields(fields) {
	if (!fields) return null;
	const frequency = str(fields.frequency);
	if (frequency === "ONCE") {
		const at = fields.atLocal ? new Date(str(fields.atLocal)).getTime() : NaN;
		return Number.isFinite(at) && at > 0 ? { frequency, interval: 1, at } : null;
	}
	const interval = Number(fields.interval);
	if (!["MINUTELY", "HOURLY", "DAILY", "WEEKLY"].includes(frequency) || !Number.isInteger(interval) || interval < 1 || interval > 10080) return null;
	if (frequency === "MINUTELY" || frequency === "HOURLY") return { frequency, interval };
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(str(fields.time).trim());
	if (!match) return null;
	const out: RecurringSlot = { frequency, interval, hour: Number(match[1]), minute: Number(match[2]) };
	if (frequency === "WEEKLY") {
		const days = orderedAutoDays(fields.days);
		if (!days.length) return null;
		out.days = days;
	}
	return out;
}

export function scheduleFieldsOf(schedule) {
	const base = { frequency: "DAILY", interval: "1", atLocal: "", time: "09:00", days: ["MO"] };
	if (!schedule) return base;
	return {
		frequency: schedule.frequency,
		interval: String(schedule.interval ?? 1),
		atLocal: schedule.frequency === "ONCE" ? localInputValue(schedule.at) : "",
		time: automationTimeText(schedule) || "09:00",
		days: orderedAutoDays(schedule.days).length ? orderedAutoDays(schedule.days) : ["MO"],
	};
}

export function automationMs(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	const parsed = Date.parse(str(value));
	return Number.isFinite(parsed) ? parsed : null;
}

/** 列表行归一：统一四种来源（codex 原生/网关托管/zcode 原生/deepseek 原生）的字段名与时间戳。 */
export function normalizeAutomations(payload) {
	return (Array.isArray(payload?.automations) ? payload.automations : [])
		.filter((a) => a && typeof a.id === "string" && a.id)
		.map((a) => {
			const id = a.id;
			const harness = str(a.harness) || (id.startsWith("zcode:") ? "zcode" : id.startsWith("deepseek:") ? "deepseek" : "codex");
			const status = str(a.status) || "PAUSED";
			return {
				id,
				name: str(a.name) || "定时任务",
				prompt: str(a.prompt),
				status,
				ended: a.ended === true || status === "COMPLETED",
				kind: str(a.kind),
				threadId: str(a.threadId),
				threadTitle: str(a.threadTitle),
				threadPath: str(a.threadPath),
				rrule: str(a.rrule),
				schedule: normalizeAutomationSchedule(a.schedule) || parseAutomationRrule(a.rrule),
				nextRunAt: automationMs(a.nextRunAt),
				lastRunAt: automationMs(a.lastRunAt),
				updatedAt: automationMs(a.updatedAt) ?? 0,
				model: str(a.model),
				effort: str(a.effort),
				harness,
				scheduler: str(a.scheduler),
				canPause: a.canPause !== false,
				lastError: str(a.lastError),
			};
		});
}

export function normalizeAutomationSourceErrors(payload) {
	return (Array.isArray(payload?.errors) ? payload.errors : [])
		.filter((e) => e && typeof e.message === "string" && e.message)
		.map((e) => ({ harness: str(e.harness) || "gateway", message: e.message.slice(0, 200) }));
}

export function normalizeAutomationModels(payload) {
	return (Array.isArray(payload?.models) ? payload.models : [])
		.filter((m) => m && typeof m.model === "string" && m.model)
		.map((m) => ({
			model: m.model,
			displayName: str(m.displayName) || str(m.name) || m.model,
			harness: str(m.harness) || "zcode",
			supportedReasoningEfforts: [...new Set((Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
				.map((e) => (typeof e === "string" ? e : str(e?.reasoningEffort)))
				.filter(Boolean))],
		}));
}

export function normalizeAutomationTargets(payload) {
	return (Array.isArray(payload?.threads) ? payload.threads : [])
		.filter((t) => t && typeof t.id === "string" && t.id)
		.map((t) => ({
			id: t.id,
			title: str(t.title) || "未命名会话",
			projectPath: str(t.projectPath),
			harness: str(t.harness),
		}));
}

export function filterAutomations(list, filter) {
	if (filter === "ACTIVE") return (list || []).filter((a) => !a.ended && a.status === "ACTIVE");
	if (filter === "PAUSED") return (list || []).filter((a) => !a.ended && a.status !== "ACTIVE");
	if (filter === "ENDED") return (list || []).filter((a) => a.ended);
	return list || [];
}

export function automationStatusLabel(task) {
	if (!task) return "已暂停";
	if (task.ended) return "已结束";
	return task.status === "ACTIVE" ? "已启用" : "已暂停";
}

/** 编辑草稿：新建给默认调度；编辑从归一 schedule 回填，解析不了的复杂调度置 preserveSchedule（表单只读、提交不发 schedule）。 */
export function automationDraftFromTask(task) {
	if (!task) {
		return {
			name: "", prompt: "", threadId: "", status: "ACTIVE",
			...scheduleFieldsOf(null),
			model: "", effort: "", targetLocked: false, preserveSchedule: false,
		};
	}
	const nativePrefixed = task.id.startsWith("zcode:") || task.id.startsWith("deepseek:");
	return {
		name: task.name || "", prompt: task.prompt || "", threadId: task.threadId || "",
		status: task.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
		...scheduleFieldsOf(task.schedule),
		model: task.model || "", effort: task.effort || "",
		targetLocked: nativePrefixed, preserveSchedule: !task.schedule,
	};
}

export function validateAutomationDraft(draft) {
	const errors = {};
	const add = (key, message) => { if (!errors[key]) errors[key] = message; };
	if (!str(draft?.name).trim()) add("name", "填写名称");
	else if (str(draft.name).length > 200) add("name", "名称过长");
	if (!str(draft?.prompt).trim()) add("prompt", "填写任务内容");
	else if (str(draft.prompt).length > 200000) add("prompt", "任务内容过长");
	if (!draft?.targetLocked && !str(draft?.threadId)) add("threadId", "选择目标会话");
	if (draft?.effort && !str(draft?.model).trim()) add("effort", "先选模型");
	if (!draft?.preserveSchedule) {
		const frequency = str(draft?.frequency);
		if (!AUTO_FREQUENCIES.includes(frequency)) add("frequency", "选择频率");
		else if (frequency === "ONCE") {
			if (!scheduleFromFields(draft)) add("atLocal", "选择日期和时间");
		} else {
			const intervalText = str(draft?.interval).trim();
			if (!/^\d+$/.test(intervalText) || Number(intervalText) < 1 || Number(intervalText) > 10080) add("interval", "填写 1–10080 的间隔");
			if (["DAILY", "WEEKLY"].includes(frequency) && !scheduleFromFields(draft)) {
				if (frequency === "WEEKLY" && /^\d+$/.test(intervalText) && Number(intervalText) >= 1
					&& /^([01]?\d|2[0-3]):([0-5]\d)$/.test(str(draft?.time).trim()) && !orderedAutoDays(draft?.days).length) add("days", "选择运行星期");
				else add("time", "填写运行时间");
			}
		}
	}
	return errors;
}

/** 草稿 -> POST/PATCH 体：新建全量；编辑只发变更字段，复杂调度/原生改绑/deepseek 状态一律不覆盖。 */
export function buildAutomationSaveBody(task, draft) {
	const schedule = draft?.preserveSchedule ? null : scheduleFromFields(draft);
	if (!task) {
		const body: AutomationChanges = {
			name: str(draft?.name).trim(), prompt: str(draft?.prompt),
			threadId: str(draft?.threadId), status: draft?.status === "PAUSED" ? "PAUSED" : "ACTIVE",
			schedule,
		};
		if (str(draft?.model)) {
			body.model = draft.model;
			if (str(draft?.effort)) body.effort = draft.effort;
		}
		return body;
	}
	const body: AutomationChanges = {};
	if (str(draft?.name).trim() !== task.name) body.name = str(draft?.name).trim();
	if (str(draft?.prompt) !== task.prompt) body.prompt = str(draft?.prompt);
	const nativePrefixed = task.id.startsWith("zcode:") || task.id.startsWith("deepseek:");
	if (!nativePrefixed && str(draft?.threadId) && draft.threadId !== task.threadId) body.threadId = draft.threadId;
	if (task.canPause !== false && !task.ended && draft?.status && draft.status !== task.status) body.status = draft.status;
	if (schedule && JSON.stringify(schedule) !== JSON.stringify(task.schedule)) body.schedule = schedule;
	if (task.harness === "zcode" && str(draft?.model)
		&& (draft.model !== task.model || (str(draft?.effort) && draft.effort !== task.effort))) {
		body.model = draft.model;
		if (str(draft?.effort)) body.effort = draft.effort;
	}
	return body;
}

export function newUuid() {
	try {
		const uuid = globalThis.crypto?.randomUUID?.();
		if (typeof uuid === "string" && uuid) return uuid;
	} catch {}
	const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
	return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

export function runNowBodyFor(task, requestId) {
	return { requestId, expectedUpdatedAt: num(task?.updatedAt) };
}

export function AutomationComposer({ targets, targetsError, models, initialTask, busy, onCancel, onSubmit, onSearchTargets, onNeedModels }) {
	const draftPreserveKey = initialTask ? "edit:" + initialTask.id : "new";
	const [draft, setDraft] = react.useState(() => (preservedState.automationDraftKey === draftPreserveKey && preservedState.automationDraft ? JSON.parse(JSON.stringify(preservedState.automationDraft)) : automationDraftFromTask(initialTask)));
	const [touched, setTouched] = react.useState({});
	const [attempted, setAttempted] = react.useState(false);
	const [search, setSearch] = react.useState("");
	const update = (patch) => setDraft((prev) => ({ ...prev, ...patch }));
	const errors = validateAutomationDraft(draft);
	const shown = (key) => Boolean((touched[key] || attempted) && errors[key]);
	const markTouched = (key) => setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
	const fieldError = (key) => shown(key)
		? (0, react_jsx_runtime.jsx)("p", { id: "auto-" + key + "-error", style: styles.fieldError, children: errors[key] })
		: null;
	const invalidProps = (key) => ({
		"aria-invalid": shown(key) ? "true" : "false",
		...(shown(key) ? { "aria-describedby": "auto-" + key + "-error" } : {}),
	});
	const targetLocked = Boolean(draft.targetLocked);
	const selectedTarget = (targets || []).find((t) => t.id === draft.threadId) || null;
	const effectiveHarness = initialTask ? initialTask.harness : (selectedTarget?.harness || "");
	const showModel = effectiveHarness === "zcode";
	const modelEntry = (models || []).find((m) => m.model === draft.model) || null;
	const effortOptions = modelEntry?.supportedReasoningEfforts?.length
		? modelEntry.supportedReasoningEfforts
		: (draft.effort ? [draft.effort] : []);
	const canPause = !initialTask || (initialTask.canPause !== false && !initialTask.ended);
	const toggleDay = (code, checked) => update({
		days: checked
			? orderedAutoDays([...(draft.days || []), code])
			: orderedAutoDays((draft.days || []).filter((d) => d !== code)),
	});
	const submit = (event) => {
		event.preventDefault();
		if (busy) return;
		const errs = validateAutomationDraft(draft);
		if (Object.keys(errs).length) {
			setAttempted(true);
			try { globalThis.document?.getElementById("auto-" + Object.keys(errs)[0])?.focus(); } catch {}
			return;
		}
		preservedState.automationDraftKey = null;
		preservedState.automationDraft = null;
		onSubmit(buildAutomationSaveBody(initialTask, draft));
	};
	react.useEffect(() => {
		if (showModel && onNeedModels) onNeedModels();
	}, [showModel, onNeedModels]);
	// 草稿模块级保留：页签切换/卸载再回来不丢已填内容（取消与提交成功时清零，见下方处理）。
	react.useEffect(() => {
		preservedState.automationDraftKey = draftPreserveKey;
		preservedState.automationDraft = JSON.parse(JSON.stringify(draft));
	}, [draft, draftPreserveKey]);
	return (0, react_jsx_runtime.jsx)("form", {
		id: "automation-composer", "aria-label": initialTask ? "编辑定时任务" : "新建定时任务",
		style: styles.detailBox, onSubmit: submit,
		children: (0, react_jsx_runtime.jsxs)("div", { children: [
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-name", style: styles.fieldLabel, children: "名称 *" }),
				(0, react_jsx_runtime.jsx)("input", {
					id: "auto-name", name: "autoName", style: styles.input, required: true, autoComplete: "off", maxLength: 200,
					value: draft.name, ...invalidProps("name"),
					onChange: (e) => update({ name: e.target.value }), onBlur: () => markTouched("name"),
				}),
				fieldError("name"),
			] }),
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-prompt", style: styles.fieldLabel, children: "任务内容 *" }),
				(0, react_jsx_runtime.jsx)("textarea", {
					id: "auto-prompt", name: "autoPrompt", style: styles.input, rows: 4, required: true,
					value: draft.prompt, ...invalidProps("prompt"),
					onChange: (e) => update({ prompt: e.target.value }), onBlur: () => markTouched("prompt"),
				}),
				fieldError("prompt"),
			] }),
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-target", style: styles.fieldLabel, children: "目标会话 *" }),
				targetLocked ? (0, react_jsx_runtime.jsxs)("div", { children: [
					(0, react_jsx_runtime.jsx)("select", {
						id: "auto-target", name: "autoTarget", style: styles.input, disabled: true,
						value: draft.threadId,
						children: (0, react_jsx_runtime.jsx)("option", { value: draft.threadId, children: [initialTask?.threadTitle || initialTask?.threadPath || draft.threadId || "无绑定会话", initialTask?.threadPath && initialTask.threadTitle ? "（" + initialTask.threadPath + "）" : ""].join("") }),
					}),
					(0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "原生任务不能改绑会话" }),
				] }) : (0, react_jsx_runtime.jsxs)("div", { children: [
					(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
						(0, react_jsx_runtime.jsx)("input", {
							id: "auto-target-search", name: "autoTargetSearch", style: { ...styles.input, flex: "1", marginBottom: "0" },
							placeholder: "按标题或项目搜索", autoComplete: "off", value: search,
							onChange: (e) => setSearch(e.target.value),
						}),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", style: styles.smallButton,
							onClick: () => onSearchTargets && onSearchTargets(search),
							children: "搜索会话",
						}),
					] }),
					(0, react_jsx_runtime.jsx)("select", {
						id: "auto-target", name: "autoTarget", style: styles.input, required: true,
						value: draft.threadId, ...invalidProps("threadId"),
						onChange: (e) => update({ threadId: e.target.value }),
						onBlur: () => markTouched("threadId"),
						children: [
							(0, react_jsx_runtime.jsx)("option", { value: "", children: targets ? "请选择会话" : "正在读取会话…" }),
							...(targets || []).map((t) => (0, react_jsx_runtime.jsx)("option", {
								value: t.id, children: t.projectPath ? (t.title + "（" + t.projectPath + "）") : t.title,
							}, t.id)),
							initialTask && draft.threadId && !selectedTarget
								? (0, react_jsx_runtime.jsx)("option", { value: draft.threadId, children: initialTask.threadTitle || draft.threadId }, draft.threadId)
								: null,
						],
					}),
					targetsError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: targetsError }) : null,
				] }),
				fieldError("threadId"),
			] }),
			canPause ? (0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-status", style: styles.fieldLabel, children: "状态" }),
				(0, react_jsx_runtime.jsx)("select", {
					id: "auto-status", name: "autoStatus", style: styles.input,
					value: draft.status,
					onChange: (e) => update({ status: e.target.value }),
					children: [
						(0, react_jsx_runtime.jsx)("option", { value: "ACTIVE", children: "已启用" }),
						(0, react_jsx_runtime.jsx)("option", { value: "PAUSED", children: "已暂停" }),
					],
				}),
			] }) : null,
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-frequency", style: styles.fieldLabel, children: "调度 *" }),
				(0, react_jsx_runtime.jsx)("select", {
					id: "auto-frequency", name: "autoFrequency", style: styles.input, required: true,
					disabled: draft.preserveSchedule || undefined,
					value: draft.frequency, ...invalidProps("frequency"),
					onChange: (e) => update({ frequency: e.target.value }),
					onBlur: () => markTouched("frequency"),
					children: AUTO_FREQUENCIES.map((f) => (0, react_jsx_runtime.jsx)("option", { value: f, children: AUTO_FREQ_LABELS[f] }, f)),
				}),
				fieldError("frequency"),
				draft.preserveSchedule
					? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "当前调度：" + (initialTask?.rrule || "复杂调度") }),
						(0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "复杂调度保持不变，仅保存名称、任务内容与状态" }),
					] })
					: draft.frequency === "ONCE"
						? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-at", style: styles.fieldLabel, children: "运行时间 *" }),
							(0, react_jsx_runtime.jsx)("input", {
								id: "auto-at", name: "autoAt", type: "datetime-local", style: styles.input, required: true,
								value: draft.atLocal, ...invalidProps("atLocal"),
								onChange: (e) => update({ atLocal: e.target.value }), onBlur: () => markTouched("atLocal"),
							}),
							fieldError("atLocal"),
						] })
						: (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsxs)("div", { children: [
								(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-interval", style: styles.fieldLabel, children: "间隔 *" }),
								(0, react_jsx_runtime.jsx)("input", {
									id: "auto-interval", name: "autoInterval", type: "text", inputMode: "numeric", pattern: "[0-9]+",
									style: styles.input, required: true, autoComplete: "off",
									value: draft.interval, ...invalidProps("interval"),
									onChange: (e) => update({ interval: e.target.value.replace(/[^0-9]/g, "") }),
									onBlur: () => markTouched("interval"),
								}),
								fieldError("interval"),
							] }),
							["DAILY", "WEEKLY"].includes(draft.frequency) ? (0, react_jsx_runtime.jsxs)("div", { children: [
								(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-time", style: styles.fieldLabel, children: "运行时间 *" }),
								(0, react_jsx_runtime.jsx)("input", {
									id: "auto-time", name: "autoTime", type: "time", style: styles.input, required: true,
									value: draft.time, ...invalidProps("time"),
									onChange: (e) => update({ time: e.target.value }), onBlur: () => markTouched("time"),
								}),
								fieldError("time"),
							] }) : null,
							draft.frequency === "WEEKLY" ? (0, react_jsx_runtime.jsxs)("fieldset", {
								style: { border: "0", margin: "8px 0", padding: "0" },
								children: [
									(0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, id: "auto-days-legend", tabIndex: -1, children: "运行星期 *" }),
									AUTO_WEEKDAYS.map((d) => (0, react_jsx_runtime.jsxs)("span", {
										style: styles.checkRow,
										children: [
											(0, react_jsx_runtime.jsx)("input", {
												id: "auto-day-" + d.code, name: "autoDay", type: "checkbox", value: d.code,
												checked: (draft.days || []).includes(d.code),
												onChange: (e) => toggleDay(d.code, e.target.checked),
											}),
											(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-day-" + d.code, children: d.label }),
										],
									}, d.code)),
									fieldError("days"),
								],
							}) : null,
						] }),
			] }),
			showModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-model", style: styles.fieldLabel, children: "模型" }),
				(0, react_jsx_runtime.jsx)("select", {
					id: "auto-model", name: "autoModel", style: styles.input,
					value: draft.model,
					onChange: (e) => update({ model: e.target.value, effort: "" }),
					children: [
						(0, react_jsx_runtime.jsx)("option", { value: "", children: initialTask ? "保持当前模型" : "会话当前模型" }),
						...(models || []).map((m) => (0, react_jsx_runtime.jsx)("option", { value: m.model, children: m.displayName }, m.model)),
						draft.model && !modelEntry
							? (0, react_jsx_runtime.jsx)("option", { value: draft.model, children: draft.model }, draft.model)
							: null,
					],
				}),
				effortOptions.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
					(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-effort", style: styles.fieldLabel, children: "强度" }),
					(0, react_jsx_runtime.jsx)("select", {
						id: "auto-effort", name: "autoEffort", style: styles.input,
						value: draft.effort, ...invalidProps("effort"),
						onChange: (e) => update({ effort: e.target.value }),
						onBlur: () => markTouched("effort"),
						children: [
							(0, react_jsx_runtime.jsx)("option", { value: "", children: "默认强度" }),
							...effortOptions.map((effort) => (0, react_jsx_runtime.jsx)("option", { value: effort, children: effort }, effort)),
						],
					}),
					fieldError("effort"),
				] }) : null,
			] }) : null,
			(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", marginTop: "8px" }, children: [
				(0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: busy ? "保存中…" : initialTask ? "保存修改" : "新建任务" }),
				(0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: () => { preservedState.automationDraftKey = null; preservedState.automationDraft = null; onCancel(); }, children: "取消" }),
			] }),
		] }),
	});
}

/** 定时任务页签：工具栏（新建/状态筛选；刷新走标题栏图标钮，与协作台一致）+ 工作行列表（启停/编辑/立即运行/删除二次确认）。 */
export function AutomationList(props) {
	const {
		tasks, loadingError, sourceErrors, filter, onFilterChange, busyIds, confirmDeleteId,
		actionError, notice, onRefresh, onCreate, onToggle, onEdit, onRun,
		onAskDelete, onCancelDelete, onConfirmDelete,
		composerMounted, composerOpen, composerTask, composerNonce, targets, targetsError,
		models, composerBusy, onSearchTargets, onNeedModels, onComposerSubmit, onComposerCancel,
	} = props;
	const visible = filterAutomations(tasks, filter);
	return (0, react_jsx_runtime.jsxs)("div", { style: styles.contentPad, children: [
		composerMounted ? (0, react_jsx_runtime.jsxs)("div", { hidden: !composerOpen, children: [
			(0, react_jsx_runtime.jsx)(AutomationComposer, {
				targets, targetsError, models, initialTask: composerTask,
				busy: composerBusy, onCancel: onComposerCancel,
				onSubmit: onComposerSubmit, onSearchTargets, onNeedModels,
			}, composerNonce),
		] }) : null,
		// 编辑/新建表单按需单独进入（25818 工作室视图隔离形态）：表单打开时列表区隐藏，不与表单堆叠；组件仍挂载，草稿保留。
		(0, react_jsx_runtime.jsxs)("div", { hidden: composerOpen, children: [
		(0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-toolbar", style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" }, children: [
			(0, react_jsx_runtime.jsx)("button", {
				type: "button", style: styles.smallButton,
				"aria-expanded": composerOpen ? "true" : "false",
				"aria-controls": "automation-composer",
				onClick: onCreate, children: "新建",
			}),
			(0, react_jsx_runtime.jsxs)("span", { style: { flex: "1" } }),
			(0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-filter", style: { ...styles.rowMeta, margin: "0" }, children: "状态筛选" }),
			(0, react_jsx_runtime.jsx)("select", {
				id: "auto-filter", name: "autoFilter",
				style: { ...styles.input, width: "auto", margin: "0" },
				value: filter,
				onChange: (e) => onFilterChange(e.target.value),
				children: [
					(0, react_jsx_runtime.jsx)("option", { value: "all", children: "全部状态" }),
					(0, react_jsx_runtime.jsx)("option", { value: "ACTIVE", children: "已启用" }),
					(0, react_jsx_runtime.jsx)("option", { value: "PAUSED", children: "已暂停" }),
					(0, react_jsx_runtime.jsx)("option", { value: "ENDED", children: "已结束" }),
				],
			}),
		] }),
		notice ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, role: "status", children: notice }) : null,
		actionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: actionError }) : null,
		sourceErrors?.length ? sourceErrors.map((e, i) => (0, react_jsx_runtime.jsx)("p", {
			style: styles.rowMeta, children: `${e.harness}：${e.message}`,
		}, e.harness + "-" + i)) : null,
		loadingError && !tasks ? (0, react_jsx_runtime.jsxs)("div", { children: [
			(0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: loadingError }),
			(0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: onRefresh, children: "重新读取" }),
		] }) : !tasks ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取定时任务…" })
		: !visible.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: tasks.length ? "该状态下没有定时任务。" : "还没有定时任务，点击新建创建第一个。" })
		: visible.map((task) => {
			const busy = Boolean(busyIds?.[task.id]);
			const confirming = confirmDeleteId === task.id;
			const meta = [
				scheduleTextFor(task),
				task.threadPath || task.threadTitle || "未绑定会话",
				"下次运行 " + (task.nextRunAt ? (timeText(task.nextRunAt) || "—") : "—"),
				task.lastRunAt ? "上次运行 " + timeText(task.lastRunAt) : "",
			].filter(Boolean).join(" · ");
			return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task", style: styles.taskCard, children: [
				(0, react_jsx_runtime.jsxs)("div", { style: { minWidth: "0" }, children: [
				(0, react_jsx_runtime.jsx)("strong", {
					style: { display: "block", margin: "0", overflowWrap: "anywhere", fontSize: "14px", fontWeight: 600, lineHeight: "1.35" },
					title: task.name, children: task.name,
				}),
				(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
					statusIndicator(task.status, automationStatusLabel(task)),
					(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, title: meta, children: meta }),
				] }),
				task.lastError ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, margin: "2px 0 0", color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: task.lastError }) : null,
				] }),
				confirming ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, role: "group", "aria-label": "确认删除定时任务", children: [
					(0, react_jsx_runtime.jsx)("span", { children: "删除这个任务？" }),
					(0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						onClick: () => onConfirmDelete(task), children: "确认删除",
					}),
					(0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						onClick: onCancelDelete, children: "取消",
					}),
				] }) : (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, children: [
					!task.ended && task.canPause !== false ? (0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						onClick: () => onToggle(task),
						children: task.status === "ACTIVE" ? "暂停" : "启用",
					}) : null,
					!task.ended ? (0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						"aria-expanded": composerOpen && composerTask?.id === task.id ? "true" : "false",
						onClick: () => onEdit(task), children: "编辑",
					}) : null,
					!task.ended ? (0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						onClick: () => onRun(task), children: "立即运行",
					}) : null,
					(0, react_jsx_runtime.jsx)("button", {
						type: "button", style: styles.smallButton, disabled: busy,
						onClick: () => onAskDelete(task), children: "删除",
					}),
				] }),
			] }, task.id);
		}),
		] }),
	] });
}

