// @cmc/workflow-studio — DAG 编排模块（目录/草稿校验、编排器、运行列表与节点检查）。
import {
  react, react_jsx_runtime, RunGraph, preservedState,
  str, num, statusIndicator, statusLabel, timeText, styles, progressBar,
} from './shared';

export const DAG_ACTIVE_RUN = new Set(["queued", "running"]);
export const DAG_NODE_TYPES = ["agent", "diff", "condition", "barrier", "handoff", "build", "test", "verify"];
export const DAG_COMMAND_TYPES = ["build", "test", "verify"];
export const DAG_TYPE_LABELS = {
	agent: "代理", diff: "差异", condition: "条件", barrier: "汇合",
	handoff: "交接", build: "npm run build", test: "npm run test", verify: "npm run verify",
};
export const DAG_CONTEXT_LABELS = { none: "不带上下文", handoff: "交接摘要", selective: "指定路径" };
export const DAG_MODE_LABELS = { all_success: "全部成功", all_settled: "全部结束", any_success: "任一成功" };
export const DAG_CONDITION_LABELS = { success: "成功", exitCode: "退出码", "diffStat.filesChanged": "变更文件数", status: "状态" };
export const DAG_STATUS_VALUES = ["succeeded", "failed", "blocked", "skipped", "cancelled"];
export const DAG_MODEL_TYPES = new Set(["agent"]);
export const DAG_TEXT_CAP = 200000;

export function DagRunInspector({ run }) {
  const [selected, select] = react.useState("");
  const node = run.nodes.find(n => n.id === selected)
    || run.nodes.find(n => ["running","failed","blocked"].includes(n.status))
    || run.nodes[0];
  return <>
    <RunGraph dag run={run} onSelect={select} />
    {dagNodeDetail(run, node, { openDagBatch: openHuddleForDagBatch })}
  </>;
}

export function normalizeDagCatalog(payload) {
	const parents = (Array.isArray(payload?.parents) ? payload.parents : [])
		.filter((p) => p && typeof p.id === "string" && p.id)
		.map((p) => ({
			id: p.id, title: str(p.title) || "主会话", projectPath: str(p.projectPath),
			commandTypes: DAG_COMMAND_TYPES.filter((t) => Array.isArray(p.commandTypes) && p.commandTypes.includes(t)),
		}));
	const models = (Array.isArray(payload?.models) ? payload.models : [])
		.filter((m) => m && typeof m.model === "string" && m.model)
		.map((m) => ({
			model: m.model,
			name: str(m.name) || m.model,
			reasoningEfforts: [...new Set((Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : []).filter((e) => typeof e === "string" && e))],
		}));
	const offered = new Set((Array.isArray(payload?.types) ? payload.types : []).filter((t) => typeof t === "string"));
	return { parents, models, types: DAG_NODE_TYPES.filter((t) => offered.has(t)) };
}

/** 当前父会话可用类型：基础类型取目录 types，build/test/verify 只认该父会话的 commandTypes（缺字段不展示）。 */
export function dagTypesForParent(catalog, parentId) {
	if (!catalog) return [];
	const offered = Array.isArray(catalog.types) && catalog.types.length ? new Set(catalog.types) : new Set(DAG_NODE_TYPES);
	const parent = (catalog.parents || []).find((p) => p.id === parentId);
	const commandTypes = parent && Array.isArray(parent.commandTypes) ? parent.commandTypes : [];
	return DAG_NODE_TYPES.filter((t) => offered.has(t) && (!DAG_COMMAND_TYPES.includes(t) || commandTypes.includes(t)));
}

type DagCondition = { field: string; equals?: boolean | number | string; gt?: number };
type DagStartNode = {
  id: string; type: string; dependsOn: string[]; label?: string; model?: string; effort?: string;
  text?: string; contextMode?: string; paths?: string[]; summary?: string; mode?: string; condition?: DagCondition;
};

export function normalizeDagCondition(condition) {
	if (!condition || typeof condition !== "object") return null;
	const out: DagCondition = { field: str(condition.field) };
	if (typeof condition.equals === "boolean" || typeof condition.equals === "number" || (typeof condition.equals === "string" && condition.equals.length <= 256)) out.equals = condition.equals;
	if (condition.gt !== undefined && condition.gt !== null && condition.gt !== "") out.gt = Number(condition.gt);
	return out.field ? out : null;
}

export function normalizeDagNode(node) {
	if (!node || typeof node !== "object") return null;
	const evidence = typeof node.evidence === "string" ? node.evidence : (node.evidence ? JSON.stringify(node.evidence) : "");
	return {
		id: str(node.id) || str(node.nodeId),
		type: str(node.type),
		dependsOn: (Array.isArray(node.dependsOn) ? node.dependsOn : []).filter((d) => typeof d === "string" && d),
		label: str(node.label) || str(node.title),
		model: str(node.model), effort: str(node.effort), text: str(node.text),
		contextMode: str(node.contextMode), mode: str(node.mode),
		paths: (Array.isArray(node.paths) ? node.paths : []).filter((p) => typeof p === "string" && p),
		condition: normalizeDagCondition(node.condition),
		status: str(node.status), taskId: str(node.taskId), batchId: str(node.batchId),
		summary: str(node.summary), error: str(node.error), evidence,
		waitingReason: str(node.waitingReason),
		leasePaths: (Array.isArray(node.leasePaths) ? node.leasePaths : []).filter((p) => typeof p === "string" && p),
		...(node.autoAcceptance === true ? { autoAcceptance: true } : {}),
	};
}

export function normalizeDagRun(run) {
	if (!run || typeof run !== "object" || typeof run.id !== "string" || !run.id) return null;
	const nodes = (Array.isArray(run.nodes) ? run.nodes : []).map(normalizeDagNode).filter(Boolean).filter((n) => n.id);
	return {
		id: run.id, title: str(run.title) || str(run.goal) || "编排运行",
		parentId: str(run.parentId), projectPath: str(run.projectPath), wakeOn: str(run.wakeOn),
		status: str(run.status), batchId: str(run.batchId), error: str(run.error),
		createdAt: run.createdAt || "", updatedAt: run.updatedAt || "", finishedAt: run.finishedAt || "",
		nodes,
		...(typeof run.autoAccept === "boolean" ? { autoAccept: run.autoAccept } : {}),
		progress: nodes.length ? { done: nodes.filter((n) => n.status === "succeeded").length, total: nodes.length } : null,
	};
}

/** dag/runs 列表行：契约 {runs:Run[]}，行上直接归一，节点进度有则带上。 */
export function normalizeDagRuns(payload) {
	return (Array.isArray(payload?.runs) ? payload.runs : []).map(normalizeDagRun).filter(Boolean);
}

/** dag/detail 与 dag/start、dag/stop 的归一：契约 {run:Run}，直接给 Run 对象也兼容旧详情形状。 */
export function normalizeDagDetail(payload) {
	return normalizeDagRun(payload?.run && typeof payload.run === "object" ? payload.run : payload);
}

export function dagPathsFromText(text) {
	return [...new Set(str(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

export function createDagNode(key, type, defaultModel) {
	const nodeType = type || "agent";
	return {
		key, type: nodeType, label: "", text: "", summary: "",
		model: nodeType === "agent" ? (defaultModel || "") : "", effort: "",
		contextMode: "none", pathsText: "", mode: "all_success",
		conditionField: "success", conditionEquals: "true", conditionGt: "0", dependsOn: [],
	};
}

export function createDagDraft(catalog) {
	return {
		title: "", wakeOn: "all", autoAccept: true,
		parentId: catalog?.parents?.[0]?.id || "",
		nodes: [createDagNode("n1", "agent", catalog?.models?.[0]?.model || "")],
	};
}

/** 已运行编排 -> 可编辑草稿：保留标题原样、父会话与节点参数，内部键按原 id（冲突/坏形状时重新编号），依赖按原 id 映射。 */
export function draftFromDagRun(run, catalog) {
	// 再用编排剔除服务端生成的自动验收节点（证据不回填草稿，服务端按选项重新生成真实证据）；显式节点原样保留。
	const srcNodes = (Array.isArray(run?.nodes) ? run.nodes : []).filter((node) => node?.autoAcceptance !== true);
	const used = new Set();
	let seq = 0;
	const keyFor = (node) => {
		let key = str(node?.id);
		if (!/^[A-Za-z0-9_-]{1,80}$/.test(key) || used.has(key)) {
			do { seq += 1; key = "n" + seq; } while (used.has(key));
		} else {
			const match = /^n(\d+)$/.exec(key);
			if (match) seq = Math.max(seq, Number(match[1]));
		}
		used.add(key);
		return key;
	};
	const keys = srcNodes.map(keyFor);
	const keyByOldId = new Map(srcNodes.map((node, i) => [str(node?.id), keys[i]]));
	const firstModel = catalog?.models?.[0]?.model || "";
	const nodes = srcNodes.map((node, i) => {
		const type = DAG_NODE_TYPES.includes(node?.type) ? node.type : "agent";
		const draft = createDagNode(keys[i], type, type === "agent" ? (str(node?.model) || firstModel) : "");
		draft.label = str(node?.label);
		draft.text = str(node?.text);
		draft.summary = str(node?.summary) || str(node?.text);
		if (type === "agent") {
			draft.model = str(node?.model) || firstModel;
			draft.effort = str(node?.effort);
			draft.contextMode = ["none", "handoff", "selective"].includes(node?.contextMode) ? node.contextMode : "none";
		}
		draft.pathsText = (Array.isArray(node?.paths) ? node.paths : []).filter((p) => typeof p === "string").join("\n");
		if (type === "barrier") draft.mode = ["all_success", "all_settled", "any_success"].includes(node?.mode) ? node.mode : "all_success";
		if (type === "condition" && node?.condition) {
			const condition = node.condition;
			draft.conditionField = Object.keys(DAG_CONDITION_LABELS).includes(condition.field) ? condition.field : "success";
			if (condition.gt !== undefined && condition.gt !== null && condition.gt !== "") draft.conditionGt = String(condition.gt);
			else if (draft.conditionField === "success") draft.conditionEquals = String(condition.equals === true);
			else if (draft.conditionField === "status") draft.conditionEquals = typeof condition.equals === "string" && condition.equals ? condition.equals : "succeeded";
			else if (typeof condition.equals === "number") draft.conditionGt = "";
		}
		draft.dependsOn = (Array.isArray(node?.dependsOn) ? node.dependsOn : [])
			.map((dep) => keyByOldId.get(str(dep))).filter(Boolean)
			.filter((dep, position, all) => dep !== keys[i] && all.indexOf(dep) === position);
		return draft;
	});
	if (!nodes.length) nodes.push(createDagNode("n1", "agent", firstModel));
	return {
		title: str(run?.title), wakeOn: ["each", "all"].includes(run?.wakeOn) ? run.wakeOn : "all",
		autoAccept: typeof run?.autoAccept === "boolean" ? run.autoAccept : true,
		parentId: str(run?.parentId), nodes,
	};
}

export function findCycleKey(nodes: Array<{ key: string; dependsOn?: string[] }>) {
	const byKey = new Map(nodes.map((n) => [n.key, n]));
	const state = new Map();
	const visit = (key) => {
		if (state.get(key) === 1) return key;
		if (state.get(key) === 2) return null;
		state.set(key, 1);
		for (const dep of byKey.get(key)?.dependsOn || []) {
			if (byKey.has(dep)) { const hit = visit(dep); if (hit) return hit; }
		}
		state.set(key, 2);
		return null;
	};
	for (const n of nodes) { const hit = visit(n.key); if (hit) return hit; }
	return null;
}

/** 草稿校验：返回 fieldKey -> {fieldId,message}（插入顺序即 Tab 焦点顺序）。只在 blur/submit 后展示由调用方控制。 */
export function validateDagDraft(draft, catalog) {
	const errors: Record<string, {fieldId: string; message: string}> = {};
	const add = (key, fieldId, message) => { if (!errors[key]) errors[key] = { fieldId, message }; };
	const title = str(draft?.title).trim();
	if (!title) add("title", "dag-title", "填写标题");
	else if (title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) add("title", "dag-title", "标题过长");
	const parentId = str(draft?.parentId);
	if (!parentId) add("parentId", "dag-parent", "选择父会话");
	else if (catalog && Array.isArray(catalog.parents) && catalog.parents.length && !catalog.parents.some((p) => p.id === parentId)) add("parentId", "dag-parent", "父会话不可用");
	if (!["each", "all"].includes(draft?.wakeOn)) add("wakeOn", "dag-wake-all", "选择唤醒方式");
	const nodes = Array.isArray(draft?.nodes) ? draft.nodes : [];
	if (!nodes.length) add("nodes", "dag-add-node", "添加节点");
	else if (nodes.length > 64) add("nodes", "dag-add-node", "节点过多");
	const keys = new Set();
	for (const node of nodes) {
		const prefix = "dag-node-" + node.key;
		if (keys.has(node.key)) add(prefix + "-type", prefix + "-type", "节点重复");
		keys.add(node.key);
		if (!DAG_NODE_TYPES.includes(node.type)) add(prefix + "-type", prefix + "-type", "选择类型");
		else if (catalog) { const allowed = dagTypesForParent(catalog, parentId); if (allowed.length && !allowed.includes(node.type)) add(prefix + "-type", prefix + "-type", "类型不可用"); }
		if (str(node.label).length > 120 || /[\u0000-\u001f\u007f]/.test(str(node.label))) add(prefix + "-label", prefix + "-label", "名称过长");
		const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
		if (node.type === "condition" && deps.length !== 1) add(prefix + "-depends", prefix + "-depends-legend", "选择一个前置节点");
		if (node.type === "barrier" && !deps.length) add(prefix + "-depends", prefix + "-depends-legend", "选择至少一个前置节点");
		if (new Set(deps).size !== deps.length) add(prefix + "-depends", prefix + "-depends-legend", "前置重复");
		for (const dep of deps) {
			if (dep === node.key) add(prefix + "-depends", prefix + "-depends-legend", "不能依赖自身");
			else if (!nodes.some((n) => n.key === dep)) add(prefix + "-depends", prefix + "-depends-legend", "前置已删除");
		}
		if (["agent", "diff"].includes(node.type) && str(node.text).length > DAG_TEXT_CAP) add(prefix + "-text", prefix + "-text", "任务过长");
		if (node.type === "agent" && !str(node.text).trim()) add(prefix + "-text", prefix + "-text", "填写任务");
		else if (node.type === "agent" && /^\/goal\s/i.test(str(node.text).trim())) add(prefix + "-text", prefix + "-text", "任务不能以 /goal 开头");
		if (node.type === "handoff") {
			if (!str(node.summary).trim()) add(prefix + "-summary", prefix + "-summary", "填写摘要");
			else if (str(node.summary).length > 8000) add(prefix + "-summary", prefix + "-summary", "摘要过长");
			if (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024)) add(prefix + "-paths", prefix + "-paths", "路径过长");
		}
		if (DAG_MODEL_TYPES.has(node.type)) {
			const modelEntry = (catalog?.models || []).find((m) => m.model === node.model);
			if (!str(node.model).trim()) add(prefix + "-model", prefix + "-model", "选择模型");
			else if (/\s/.test(str(node.model))) add(prefix + "-model", prefix + "-model", "模型不可用");
			else if (catalog && Array.isArray(catalog.models) && catalog.models.length && !modelEntry) add(prefix + "-model", prefix + "-model", "模型不可用");
			if (node.effort && !node.model) add(prefix + "-effort", prefix + "-effort", "先选模型");
			else if (node.effort && modelEntry && !modelEntry.reasoningEfforts.includes(node.effort)) add(prefix + "-effort", prefix + "-effort", "强度不可用");
			if (!["none", "handoff", "selective"].includes(node.contextMode || "none")) add(prefix + "-context", prefix + "-context", "选择上下文");
			if (node.contextMode === "selective" && !dagPathsFromText(node.pathsText).length) add(prefix + "-paths", prefix + "-paths", "填写路径");
		}
		if (node.type === "diff" && (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024))) add(prefix + "-paths", prefix + "-paths", "路径过长");
		if (DAG_MODEL_TYPES.has(node.type) && node.contextMode === "selective" && (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024))) add(prefix + "-paths", prefix + "-paths", "路径过长");
		if (node.type === "barrier" && !["all_success", "all_settled", "any_success"].includes(node.mode || "all_success")) add(prefix + "-mode", prefix + "-mode", "选择汇合方式");
		if (node.type === "condition") {
			if (!Object.keys(DAG_CONDITION_LABELS).includes(node.conditionField)) add(prefix + "-condition", prefix + "-condition-field", "选择条件");
			else if (node.conditionField === "success" && !["true", "false"].includes(String(node.conditionEquals))) add(prefix + "-condition", prefix + "-condition-value", "选择结果");
			else if (node.conditionField === "status" && !DAG_STATUS_VALUES.includes(String(node.conditionEquals))) add(prefix + "-condition", prefix + "-condition-value", "选择状态");
			else if (node.conditionField !== "success" && node.conditionField !== "status" && (!/^\d+$/.test(str(node.conditionGt).trim()) || Number(node.conditionGt) > 1000000000)) add(prefix + "-condition", prefix + "-condition-value", "填写大于的整数");
		}
	}
	const cycleKey = nodes.length ? findCycleKey(nodes) : null;
	if (cycleKey) add("dag-node-" + cycleKey + "-depends", "dag-node-" + cycleKey + "-depends-legend", "依赖成环");
	return errors;
}

/** 草稿 -> dag/start 请求体（不含 requestId）：按类型白名单拼字段，绝不带命令/目录/环境等键。 */
export function buildDagStartBody(draft) {
	const nodes = (draft.nodes || []).map((node) => {
		const out: DagStartNode = { id: node.key, type: node.type, dependsOn: [...new Set<string>(node.dependsOn || [])] };
		const label = str(node.label).trim();
		if (label) out.label = label;
		if (DAG_MODEL_TYPES.has(node.type)) {
			if (str(node.model)) out.model = node.model;
			if (str(node.model) && str(node.effort)) out.effort = node.effort;
			const text = str(node.text).trim();
			if (text) out.text = node.text;
			out.contextMode = node.contextMode || "none";
			const paths = dagPathsFromText(node.pathsText);
			if (out.contextMode === "selective" && paths.length) out.paths = paths;
		} else if (node.type === "diff") {
			if (str(node.text).trim()) out.text = node.text;
			const paths = dagPathsFromText(node.pathsText);
			if (paths.length) out.paths = paths;
		} else if (node.type === "handoff") {
			if (str(node.summary).trim()) out.summary = str(node.summary).trim();
			const paths = dagPathsFromText(node.pathsText);
			if (paths.length) out.paths = paths;
		} else if (node.type === "barrier") {
			out.mode = node.mode || "all_success";
		} else if (node.type === "condition") {
			out.condition = node.conditionField === "success"
				? { field: "success", equals: String(node.conditionEquals) === "true" }
				: node.conditionField === "status"
					? { field: "status", equals: String(node.conditionEquals || "succeeded") }
					: { field: node.conditionField, gt: Number(node.conditionGt || 0) };
		}
		return out;
	});
	return { parentId: draft.parentId, title: str(draft.title).trim(), wakeOn: draft.wakeOn || "all", ...(typeof draft.autoAccept === "boolean" ? { autoAccept: draft.autoAccept } : {}), nodes };
}

export function newDagRequestId() {
	let suffix = "";
	try { suffix = globalThis.crypto?.randomUUID?.() || ""; } catch {}
	if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
	return ("dag-start-" + Date.now().toString(36) + "-" + suffix).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}

export function dagBatchGroupId(batchId) {
	const id = str(batchId);
	return id ? "batch:" + id : "";
}

/** Huddle 精确批次跳转：只认 batch:<batchId> 组，无批次不派发（不误开别组）。 */
export function openHuddleForDagBatch(batchId, runId) {
	const groupId = dagBatchGroupId(batchId);
	if (!groupId) return false;
	const detail: { groupId: string; batchId: string; runId?: string } = { groupId, batchId: str(batchId) };
	if (str(runId)) detail.runId = str(runId);
	window.dispatchEvent(new CustomEvent("cmc-huddle:open", { detail }));
	return true;
}

export function openHuddleForDagRun(run) {
	return openHuddleForDagBatch(run?.batchId, run?.id || run?.runId);
}

export function dagNodeDetail(run, node, handlers) {
	if (!node) return (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无节点记录" });
	const depLabels = node.dependsOn.map((id) => run.nodes.find((n) => n.id === id)?.label || id).filter(Boolean);
	const modelLine = [node.model, node.effort].filter(Boolean).join(" ");
	return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-node", "data-status": node.status, style: styles.nodeRow, children: [
		(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
			(0, react_jsx_runtime.jsx)("b", { children: node.label || node.id }),
			DAG_TYPE_LABELS[node.type] ? (0, react_jsx_runtime.jsx)("span", { children: DAG_TYPE_LABELS[node.type] }) : null,
			node.autoAcceptance ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "自动验收" }) : null,
			statusIndicator(node.status),
			modelLine ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: modelLine }) : null,
		] }),
		depLabels.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "前置 " + depLabels.join("、") }) : null,
		node.condition?.field ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "条件 " + (DAG_CONDITION_LABELS[node.condition.field] || node.condition.field) + (node.condition.equals !== undefined ? " 等于 " + String(node.condition.equals) : node.condition.gt !== undefined ? " 大于 " + node.condition.gt : "") }) : null,
		node.waitingReason ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: node.waitingReason }) : null,
		node.leasePaths?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "占用路径 " + node.leasePaths.join("、") }) : null,
		node.summary ? (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.summary }) : null,
		node.evidence ? (0, react_jsx_runtime.jsxs)("details", { children: [
			(0, react_jsx_runtime.jsx)("summary", { children: "结果" }),
			(0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.evidence }),
		] }) : null,
		node.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: node.error }) : null,
		node.batchId ? (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
			(0, react_jsx_runtime.jsx)("button", {
				type: "button", style: styles.smallButton,
				onClick: () => handlers.openDagBatch(node.batchId, run.id),
				children: "协作台",
			}),
		] }) : null,
	] });
}

export function DagComposer({ catalog, catalogError, busy, onReload, onStart, initialDraft, heading }) {
	const [draft, setDraft] = react.useState(() => (initialDraft ? JSON.parse(JSON.stringify(initialDraft)) : preservedState.dagDraft ? JSON.parse(JSON.stringify(preservedState.dagDraft)) : createDagDraft(catalog)));
	const [touched, setTouched] = react.useState({});
	const [attempted, setAttempted] = react.useState(false);
	const seqRef = react.useRef(initialDraft ? initialDraft.nodes.reduce((max, n) => { const match = /^n(\d+)$/.exec(n.key || ""); return match ? Math.max(max, Number(match[1])) : max; }, 1) : 1);
	react.useEffect(() => {
		if (!catalog) return;
		// 目录到位时只补空缺的默认父会话/首个真实模型；已有选择不覆盖。
		setDraft((prev) => {
			const parentId = !prev.parentId && catalog.parents?.length ? catalog.parents[0].id : prev.parentId;
			const firstModel = catalog.models?.[0]?.model || "";
			const nodes = firstModel ? prev.nodes.map((n) => (n.type === "agent" && !n.model ? { ...n, model: firstModel } : n)) : prev.nodes;
			return parentId !== prev.parentId || nodes !== prev.nodes ? { ...prev, parentId, nodes } : prev;
		});
	}, [catalog]);
	// 草稿模块级保留：页签切换/卸载再回来不丢已填内容（显式再用种子与提交成功除外）。
	react.useEffect(() => {
		preservedState.dagDraft = JSON.parse(JSON.stringify(draft));
	}, [draft]);
	const errors = validateDagDraft(draft, catalog);
	const shown = (key) => Boolean((touched[key] || attempted) && errors[key]);
	const markTouched = (key) => setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
	const invalidProps = (key) => ({
		"aria-invalid": shown(key) ? "true" : "false",
		...(shown(key) ? { "aria-describedby": errors[key].fieldId + "-error" } : {}),
	});
	const fieldError = (key) => shown(key)
		? (0, react_jsx_runtime.jsx)("p", { id: errors[key].fieldId + "-error", style: styles.fieldError, children: errors[key].message })
		: null;
	const updateDraft = (patch) => setDraft((prev) => ({ ...prev, ...patch }));
	const updateNode = (key, patch) => setDraft((prev) => ({
		...prev,
		nodes: prev.nodes.map((n) => (n.key === key ? { ...n, ...patch } : n)),
	}));
	const addNode = () => {
		seqRef.current += 1;
		const key = "n" + seqRef.current;
		setDraft((prev) => ({ ...prev, nodes: [...prev.nodes, createDagNode(key, "agent", catalog?.models?.[0]?.model || "")] }));
	};
	const removeNode = (key) => setDraft((prev) => ({
		...prev,
		nodes: prev.nodes.filter((n) => n.key !== key).map((n) => ({ ...n, dependsOn: n.dependsOn.filter((d) => d !== key) })),
	}));
	const toggleDep = (key, dep, checked) => updateNode(key, {
		dependsOn: checked
			? [...new Set([...(draft.nodes.find((n) => n.key === key)?.dependsOn || []), dep])]
			: (draft.nodes.find((n) => n.key === key)?.dependsOn || []).filter((d) => d !== dep),
	});
	const onSubmit = (event) => {
		event.preventDefault();
		if (busy) return;
		const errs = validateDagDraft(draft, catalog);
		if (Object.keys(errs).length) {
			setAttempted(true);
			const first = Object.values(errs)[0];
			try { globalThis.document?.getElementById(first.fieldId)?.focus(); } catch {}
			return;
		}
		preservedState.dagDraft = null;
		onStart(buildDagStartBody(draft));
	};
	if (!catalog) {
		return (0, react_jsx_runtime.jsxs)("div", { style: styles.detailBox, children: [
			catalogError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: catalogError }) : null,
			(0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: onReload, children: "重新读取" }),
		] });
	}
	const nodeLabel = (node, index) => str(node.label).trim() || ("节点" + (index + 1));
	const allowedTypes = dagTypesForParent(catalog, draft.parentId);
	const agentCount = draft.nodes.filter((n) => n.type === "agent").length;
	const autoAcceptChecked = draft.autoAccept !== false;
	const presentTypes = new Set(draft.nodes.map((n) => n.type));
	const autoPresets = ["build", "test"].filter((t) => allowedTypes.includes(t) && !presentTypes.has(t));
	return (0, react_jsx_runtime.jsx)("form", {
		id: "dag-composer", "aria-label": heading || "新建编排", style: styles.detailBox, onSubmit,
		children: (0, react_jsx_runtime.jsxs)("div", { children: [
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-title", style: styles.fieldLabel, children: "标题 *" }),
				(0, react_jsx_runtime.jsx)("input", {
					id: "dag-title", name: "dagTitle", style: styles.input, required: true, autoComplete: "off",
					value: draft.title, ...invalidProps("title"),
					onChange: (e) => updateDraft({ title: e.target.value }),
					onBlur: () => markTouched("title"),
				}),
				fieldError("title"),
			] }),
			(0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-parent", style: styles.fieldLabel, children: "父会话 *" }),
				(0, react_jsx_runtime.jsx)("select", {
					id: "dag-parent", name: "dagParent", style: styles.input, required: true,
					value: draft.parentId, ...invalidProps("parentId"),
					onChange: (e) => updateDraft({ parentId: e.target.value }),
					onBlur: () => markTouched("parentId"),
					children: catalog.parents.map((p) => (0, react_jsx_runtime.jsx)("option", {
						value: p.id, children: p.projectPath ? (p.title + "（" + p.projectPath + "）") : p.title,
					}, p.id)),
				}),
				fieldError("parentId"),
			] }),
			(0, react_jsx_runtime.jsxs)("fieldset", { style: { border: "0", margin: "8px 0", padding: "0" }, children: [
				(0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, children: "完成唤醒 *" }),
				(0, react_jsx_runtime.jsx)("span", { style: styles.checkRow, children: [
					(0, react_jsx_runtime.jsx)("input", {
						id: "dag-wake-each", name: "dagWakeOn", type: "radio", value: "each", required: true,
						checked: draft.wakeOn === "each", ...invalidProps("wakeOn"),
						onChange: () => updateDraft({ wakeOn: "each" }), onBlur: () => markTouched("wakeOn"),
					}),
					(0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-wake-each", children: "逐个" }),
				] }),
				(0, react_jsx_runtime.jsx)("span", { style: styles.checkRow, children: [
					(0, react_jsx_runtime.jsx)("input", {
						id: "dag-wake-all", name: "dagWakeOn", type: "radio", value: "all",
						checked: draft.wakeOn === "all", ...invalidProps("wakeOn"),
						onChange: () => updateDraft({ wakeOn: "all" }), onBlur: () => markTouched("wakeOn"),
					}),
					(0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-wake-all", children: "整批" }),
				] }),
				fieldError("wakeOn"),
			] }),
			agentCount >= 2 ? (0, react_jsx_runtime.jsxs)("div", { children: [
				(0, react_jsx_runtime.jsxs)("span", { style: styles.checkRow, children: [
					(0, react_jsx_runtime.jsx)("input", {
						id: "dag-auto-accept", name: "dagAutoAccept", type: "checkbox",
						checked: autoAcceptChecked,
						onChange: (e) => updateDraft({ autoAccept: e.target.checked }),
					}),
					(0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-auto-accept", children: "自动验收" }),
				] }),
				autoAcceptChecked ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: autoPresets.length ? "将运行 " + autoPresets.map((t) => DAG_TYPE_LABELS[t]).join("、") + "，最后生成验收交接" : "无可用 npm 预设，仅追加差异与验收交接" }) : null,
			] }) : null,
			draft.nodes.length > 0 && !findCycleKey(draft.nodes) ? <RunGraph dag run={{
				id: "draft", status: "queued",
				nodes: draft.nodes.map((node, index) => ({
					...node, id: node.key, label: nodeLabel(node, index), status: "queued",
				})),
			}} onSelect={id => document.getElementById("dag-node-" + id + "-type")?.focus()} /> : null,
			draft.nodes.map((node, index) => {
				const prefix = "dag-node-" + node.key;
				const isModel = DAG_MODEL_TYPES.has(node.type);
				const modelEntry = (catalog.models || []).find((m) => m.model === node.model);
				const showText = ["agent", "diff"].includes(node.type);
				const showPaths = node.type === "diff" || node.type === "handoff" || (isModel && node.contextMode === "selective");
				const depKey = prefix + "-depends";
				return (0, react_jsx_runtime.jsxs)("fieldset", {
					style: styles.nodeFieldset, onBlur: () => markTouched(depKey),
					children: [
						(0, react_jsx_runtime.jsx)("legend", { id: prefix + "-depends-legend", tabIndex: -1, children: nodeLabel(node, index) }),
						(0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-type", style: styles.fieldLabel, children: "类型 *" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-type", name: "dag-type-" + node.key, style: styles.input, required: true,
								value: node.type, ...invalidProps(prefix + "-type"),
								onChange: (e) => { const nextType = e.target.value; updateNode(node.key, { type: nextType, ...(nextType === "agent" && !node.model && catalog.models?.[0] ? { model: catalog.models[0].model, effort: "" } : {}) }); },
								onBlur: () => markTouched(prefix + "-type"),
								children: DAG_NODE_TYPES.filter((t) => allowedTypes.includes(t) || t === node.type).map((t) => {
								const unavailable = !allowedTypes.includes(t);
								return (0, react_jsx_runtime.jsx)("option", { value: t, disabled: unavailable || undefined, children: (DAG_TYPE_LABELS[t] || t) + (unavailable ? "（不可用）" : "" ) }, t);
							}),
							}),
							fieldError(prefix + "-type"),
						] }),
						(0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-label", style: styles.fieldLabel, children: "名称" }),
							(0, react_jsx_runtime.jsx)("input", {
								id: prefix + "-label", name: "dag-label-" + node.key, style: styles.input, autoComplete: "off",
								value: node.label, ...invalidProps(prefix + "-label"),
								onChange: (e) => updateNode(node.key, { label: e.target.value }),
								onBlur: () => markTouched(prefix + "-label"),
							}),
							fieldError(prefix + "-label"),
						] }),
						showText ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-text", style: styles.fieldLabel, children: node.type === "agent" ? "任务 *" : "任务" }),
							(0, react_jsx_runtime.jsx)("textarea", {
								id: prefix + "-text", name: "dag-text-" + node.key, style: styles.input, rows: 3,
								required: node.type === "agent",
								value: node.text, ...invalidProps(prefix + "-text"),
								onChange: (e) => updateNode(node.key, { text: e.target.value }),
								onBlur: () => markTouched(prefix + "-text"),
							}),
							fieldError(prefix + "-text"),
						] }) : null,
						node.type === "handoff" ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-summary", style: styles.fieldLabel, children: "摘要 *" }),
							(0, react_jsx_runtime.jsx)("textarea", {
								id: prefix + "-summary", name: "dag-summary-" + node.key, style: styles.input, rows: 3, required: true,
								value: node.summary, ...invalidProps(prefix + "-summary"),
								onChange: (e) => updateNode(node.key, { summary: e.target.value }),
								onBlur: () => markTouched(prefix + "-summary"),
							}),
							fieldError(prefix + "-summary"),
						] }) : null,
						isModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-model", style: styles.fieldLabel, children: "模型 *" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-model", name: "dag-model-" + node.key, style: styles.input, required: true,
								value: node.model, ...invalidProps(prefix + "-model"),
								onChange: (e) => updateNode(node.key, { model: e.target.value, effort: "" }),
								onBlur: () => markTouched(prefix + "-model"),
								children: catalog.models.map((m) => (0, react_jsx_runtime.jsx)("option", { value: m.model, children: m.name }, m.model)),
							}),
							fieldError(prefix + "-model"),
						] }) : null,
						isModel && modelEntry?.reasoningEfforts?.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-effort", style: styles.fieldLabel, children: "强度" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-effort", name: "dag-effort-" + node.key, style: styles.input,
								value: node.effort, ...invalidProps(prefix + "-effort"),
								onChange: (e) => updateNode(node.key, { effort: e.target.value }),
								onBlur: () => markTouched(prefix + "-effort"),
								children: [
									(0, react_jsx_runtime.jsx)("option", { value: "", children: "默认强度" }),
									...modelEntry.reasoningEfforts.map((effort) => (0, react_jsx_runtime.jsx)("option", { value: effort, children: effort }, effort)),
								],
							}),
							fieldError(prefix + "-effort"),
						] }) : null,
						isModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-context", style: styles.fieldLabel, children: "上下文" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-context", name: "dag-context-" + node.key, style: styles.input,
								value: node.contextMode, ...invalidProps(prefix + "-context"),
								onChange: (e) => updateNode(node.key, { contextMode: e.target.value }),
								onBlur: () => markTouched(prefix + "-context"),
								children: Object.entries(DAG_CONTEXT_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value)),
							}),
							fieldError(prefix + "-context"),
						] }) : null,
						showPaths ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-paths", style: styles.fieldLabel, children: "路径（一行一个）" }),
							(0, react_jsx_runtime.jsx)("textarea", {
								id: prefix + "-paths", name: "dag-paths-" + node.key, style: styles.input, rows: 2,
								value: node.pathsText, ...invalidProps(prefix + "-paths"),
								onChange: (e) => updateNode(node.key, { pathsText: e.target.value }),
								onBlur: () => markTouched(prefix + "-paths"),
							}),
							fieldError(prefix + "-paths"),
						] }) : null,
						node.type === "barrier" ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-mode", style: styles.fieldLabel, children: "汇合方式" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-mode", name: "dag-mode-" + node.key, style: styles.input,
								value: node.mode, ...invalidProps(prefix + "-mode"),
								onChange: (e) => updateNode(node.key, { mode: e.target.value }),
								onBlur: () => markTouched(prefix + "-mode"),
								children: Object.entries(DAG_MODE_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value)),
							}),
							fieldError(prefix + "-mode"),
						] }) : null,
						node.type === "condition" ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-field", style: styles.fieldLabel, children: "条件 *" }),
							(0, react_jsx_runtime.jsx)("select", {
								id: prefix + "-condition-field", name: "dag-condition-field-" + node.key, style: styles.input, required: true,
								value: node.conditionField, ...invalidProps(prefix + "-condition"),
								onChange: (e) => updateNode(node.key, { conditionField: e.target.value }),
								onBlur: () => markTouched(prefix + "-condition"),
								children: Object.entries(DAG_CONDITION_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value)),
							}),
							node.conditionField === "success" || node.conditionField === "status"
								? (0, react_jsx_runtime.jsxs)("div", { children: [
									(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-value", style: styles.fieldLabel, children: node.conditionField === "success" ? "结果 *" : "状态 *" }),
									(0, react_jsx_runtime.jsx)("select", {
										id: prefix + "-condition-value", name: "dag-condition-value-" + node.key, style: styles.input, required: true,
										value: String(node.conditionEquals), ...invalidProps(prefix + "-condition"),
										onChange: (e) => updateNode(node.key, { conditionEquals: e.target.value }),
										onBlur: () => markTouched(prefix + "-condition"),
										children: node.conditionField === "success" ? [
											(0, react_jsx_runtime.jsx)("option", { value: "true", children: "成立" }),
											(0, react_jsx_runtime.jsx)("option", { value: "false", children: "不成立" }),
										] : DAG_STATUS_VALUES.map((value) => (0, react_jsx_runtime.jsx)("option", { value, children: statusLabel(value) }, value)),
							}),
								] })
								: (0, react_jsx_runtime.jsxs)("div", { children: [
									(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-value", style: styles.fieldLabel, children: "大于 *" }),
									(0, react_jsx_runtime.jsx)("input", {
										id: prefix + "-condition-value", name: "dag-condition-gt-" + node.key, style: styles.input,
										type: "text", inputMode: "numeric", pattern: "[0-9]+", required: true, autoComplete: "off",
										value: node.conditionGt, ...invalidProps(prefix + "-condition"),
										onChange: (e) => updateNode(node.key, { conditionGt: e.target.value.replace(/[^0-9]/g, "") }),
										onBlur: () => markTouched(prefix + "-condition"),
									}),
								] }),
							fieldError(prefix + "-condition"),
						] }) : null,
						draft.nodes.length > 1 ? (0, react_jsx_runtime.jsxs)("fieldset", {
							style: { border: "0", margin: "8px 0", padding: "0" },
							children: [
								(0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, children: "前置节点" }),
								draft.nodes.map((other, otherIndex) => other.key === node.key ? null : (0, react_jsx_runtime.jsxs)("span", {
									style: styles.checkRow,
									children: [
										(0, react_jsx_runtime.jsx)("input", {
											id: prefix + "-depends-" + other.key, name: "dag-depends-" + node.key, type: "checkbox",
											value: other.key, checked: node.dependsOn.includes(other.key),
											onChange: (e) => toggleDep(node.key, other.key, e.target.checked),
										}),
										(0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-depends-" + other.key, children: nodeLabel(other, otherIndex) }),
									],
								}, other.key)),
								fieldError(depKey),
							],
						}) : null,
						draft.nodes.length === 1 ? fieldError(depKey) : null,
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", style: styles.smallButton,
							"aria-label": "删除节点 " + nodeLabel(node, index),
							onClick: () => removeNode(node.key),
							children: "删除节点",
						}),
					]}, node.key);
			})
			, (0, react_jsx_runtime.jsx)("button", {
				id: "dag-add-node", type: "button", style: styles.smallButton,
				onClick: () => { addNode(); markTouched("nodes"); },
				children: "添加节点",
			}),
			fieldError("nodes"),
			(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", marginTop: "8px" }, children: [
				(0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: busy ? "运行中…" : "运行编排" }),
				(0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: onReload, children: "重新读取" }),
			] }),
		] }),
	});
}


export function DagRunsView({
  selectedRunId, dagRunningCount, dagComposerOpen, dagActionError, dagRunsError, dagSelectedRunId,
  dagRuns, dagDetailError, dagDetail, dagBusy,
  loadDagRuns, loadDagDetail, openDagRun, reuseDagRun, stopDagRun,
}) {
  return (
				selectedRunId ? null : (0, react_jsx_runtime.jsxs)("div", { style: styles.detailBox, children: [
					(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline" }, children: [
						(0, react_jsx_runtime.jsx)("span", { style: styles.sectionTitle, children: "编排运行" }),
						dagRunningCount ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: dagRunningCount + " 个在跑" }) : null,
						(0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", style: styles.smallButton,
							onClick: () => { void loadDagRuns(true); if (dagSelectedRunId) void loadDagDetail(dagSelectedRunId, true); },
							children: "刷新编排",
						}),
					] }),
					!dagComposerOpen && dagActionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagActionError }) : null,
					dagRunsError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagRunsError }) : null,
					dagSelectedRunId ? null : !dagRuns ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取编排运行…" })
					: !dagRuns.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无编排运行。" })
					: dagRuns.map((run) => (0, react_jsx_runtime.jsxs)("button", {
						type: "button", className: "cmc-wf-run-item",
						style: { ...styles.row, ...styles.runItem, ...(dagSelectedRunId === run.id ? styles.runItemActive : {}) },
						"aria-pressed": dagSelectedRunId === run.id ? "true" : "false",
						onClick: () => openDagRun(run),
						children: [
							(0, react_jsx_runtime.jsx)("strong", { style: { display: "block", width: "100%", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: run.title, children: run.title }),
							(0, react_jsx_runtime.jsxs)("span", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
								run.title !== "编排" ? (0, react_jsx_runtime.jsx)("span", { style: styles.badge, children: "编排" }) : null,
								statusIndicator(run.status),
								(0, react_jsx_runtime.jsx)("small", { style: styles.rowMeta, children: [
									run.progress ? (run.progress.done + "/" + run.progress.total + " 个节点 ") : "",
									timeText(run.updatedAt || run.createdAt),
								] }),
							] }),
						],
					}, run.id)),
					dagSelectedRunId ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-run-detail", style: styles.detailBox, children: [
						dagDetailError && !dagDetail ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagDetailError })
						: !dagDetail ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取运行详情…" })
						: (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }, children: [
								(0, react_jsx_runtime.jsx)("strong", { style: { fontWeight: 600, fontSize: "14px", lineHeight: "1.35", overflowWrap: "anywhere", minWidth: "0" }, children: dagDetail.title || "运行详情" }),
								statusIndicator(dagDetail.status),
								(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: timeText(dagDetail.updatedAt || dagDetail.createdAt) }),
								(0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
								(0, react_jsx_runtime.jsx)("button", {
								type: "button", style: styles.smallButton,
								onClick: () => reuseDagRun(dagDetail),
								children: "再用此编排",
							}),
							dagDetail.batchId ? (0, react_jsx_runtime.jsx)("button", {
									type: "button", style: styles.smallButton,
									onClick: () => openHuddleForDagRun(dagDetail),
									children: "查看协作台",
								}) : null,
								DAG_ACTIVE_RUN.has(dagDetail.status) ? (0, react_jsx_runtime.jsx)("button", {
									type: "button", style: styles.smallButton, disabled: dagBusy,
									onClick: () => void stopDagRun(dagDetail.id),
									children: "停止",
								}) : null,
							] }),
							dagDetail.projectPath ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: dagDetail.projectPath }) : null,
							progressBar(dagDetail),
							dagDetail.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: dagDetail.error }) : null,
							dagDetailError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagDetailError }) : null,
							dagDetail.nodes.length ? <DagRunInspector key={dagDetail.id} run={dagDetail} /> : (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无节点记录" }),
						] }),
					] }) : null,
				] })
  );
}
