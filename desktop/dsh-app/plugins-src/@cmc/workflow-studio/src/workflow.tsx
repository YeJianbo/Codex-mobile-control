// @cmc/workflow-studio — 通用工作流模块（模板预览、运行实例、审批与节点详情）。
import {
  react, react_jsx_runtime, RunGraph,
  ACTIVE_RUN, REQUEST_TIMEOUT_MS,
  str, num, statusIndicator, timeText, errorText, withTimeout, studioApi, styles, progressBar,
} from './shared';

export function TemplatePreview({ workflow }) {
  const [open, setOpen] = react.useState(false);
  const [selected, select] = react.useState("");
  const node = workflow.nodes.find(n => n.nodeId === selected) || workflow.nodes[0];
  return <div style={{ flexBasis: "100%", minWidth: 0 }}>
    <button type="button" style={styles.smallButton} aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "收起流程" : "预览流程"} · {workflow.nodes.length} 步
    </button>
    {open && <>
      <RunGraph run={workflow} onSelect={select} />
      <div className="cmc-wf-node" style={styles.nodeRow}>
        <strong>{node.title || node.nodeId}</strong>
        <div style={styles.rowMeta}>{[node.model, node.effort].filter(Boolean).join(" · ")}</div>
        {node.instruction && <p style={styles.pre}>{node.instruction}</p>}
        {node.acceptance && <p style={styles.rowMeta}>验收：{node.acceptance}</p>}
      </div>
    </>}
  </div>;
}

export function newStartRequestId() {
	let suffix = "";
	try {
		const uuid = globalThis.crypto?.randomUUID?.();
		if (typeof uuid === "string" && uuid) suffix = uuid;
	} catch {}
	if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
	return ("wf-start-" + Date.now().toString(36) + "-" + suffix).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}

/** runs/start 请求体：不带 permission，沿用工作流保存的权限与现有审批流；项目只回带列表里读到的绑定值供服务端核对。 */
export function startBodyFor(workflow, requestId) {
	return { workflowId: workflow.id, requestId, expectedProjectPath: str(workflow.projectPath) };
}

/** 工作流列表：只保留有 id 的条目。 */
export function normalizeWorkflows(payload) {
	return (Array.isArray(payload?.workflows) ? payload.workflows : [])
		.filter((w) => w && typeof w.id === "string" && w.id)
		.map((w) => ({
			id: w.id,
			title: str(w.title) || "工作流",
			projectPath: str(w.projectPath),
			nodes: (Array.isArray(w.definition?.steps) ? w.definition.steps : [])
				.filter(n => n && !n.hidden && n.visible !== false).map(normalizeNode).filter(n => n.nodeId),
		}));
}

/** 运行列表行（runs 列表不带节点/进度，进度在详情里）。 */
export function normalizeRuns(payload, workflowTitle) {
	return (Array.isArray(payload?.runs) ? payload.runs : [])
		.filter((r) => r && typeof r.id === "string" && r.id)
		.map((r) => ({
			id: r.id,
			workflowId: str(r.workflowId),
			workflowTitle: str(workflowTitle),
			title: str(r.goal) || str(workflowTitle) || "运行",
			status: str(r.status),
			projectPath: str(r.projectPath),
			createdAt: r.createdAt || "",
			finishedAt: r.finishedAt || "",
			updatedAt: r.updatedAt || "",
			progress: r.progress && typeof r.progress === "object"
				? { done: num(r.progress.done), total: num(r.progress.total) }
				: null,
		}));
}

export function normalizeNode(node) {
	return {
		nodeId: str(node?.nodeId) || str(node?.id),
		ordinal: num(node?.ordinal),
		title: str(node?.title),
		status: str(node?.status),
		model: str(node?.model),
		effort: str(node?.effort),
		activity: str(node?.activity),
		acceptance: str(node?.acceptance),
		instruction: str(node?.instruction),
		output: str(node?.output),
		error: str(node?.error),
		threadId: str(node?.threadId),
		parallelGroup: str(node?.parallelGroup),
	};
}

/** 详情归一：节点、进度（缺失时按节点状态实算，不伪造）、审批、协作消息。 */
export function normalizeRunDetail(payload) {
	if (!payload || typeof payload !== "object" || typeof payload.id !== "string") return null;
	const nodes = (Array.isArray(payload.nodes) ? payload.nodes : []).filter(n => !n?.hidden && n?.visible !== false).map(normalizeNode).filter((n) => n.nodeId);
	const progress = payload.progress && typeof payload.progress === "object" && num(payload.progress.total) > 0
		? { done: num(payload.progress.done), total: num(payload.progress.total) }
		: { done: nodes.filter((n) => n.status === "completed").length, total: nodes.length };
	return {
		id: payload.id,
		workflowId: str(payload.workflowId),
		status: str(payload.status),
		goal: str(payload.goal),
		projectPath: str(payload.projectPath),
		error: str(payload.error),
		activeNodeId: str(payload.activeNodeId),
		createdAt: payload.createdAt || "",
		finishedAt: payload.finishedAt || "",
		nodes,
		progress,
		failedCount: nodes.filter((n) => n.status === "failed").length,
		approvals: (Array.isArray(payload.approvals) ? payload.approvals : [])
			.filter((a) => a && typeof a.id === "string" && a.id)
			.map((a) => ({ id: a.id, title: str(a.title) || "需要你的确认", detail: str(a.detail) })),
		messages: (Array.isArray(payload.messages) ? payload.messages : [])
			.filter((m) => m && typeof m.text === "string")
			.map((m) => ({
				id: str(m.id),
				from: str(m.from),
				to: str(m.to),
				text: m.text,
				createdAt: m.createdAt || "",
			})),
	};
}

export function parseApprovalQuestions(approval) {
	try {
		const detail = JSON.parse(approval?.detail || "{}");
		return Array.isArray(detail?.questions) ? detail.questions : [];
	} catch {
		return [];
	}
}

export function canRetryNode(run, node) {
	return Boolean(run && node && ["failed", "stopped", "skipped", "uncertain"].includes(node.status) && !ACTIVE_RUN.has(run.status));
}

export function activeNodes(run) {
	return (run?.nodes || []).filter((n) => n.status === "running" || n.status === "waiting_approval");
}

/** 详情一键去协作台：派发 cmc-huddle:open 带 workflow:<runId> 组目标，无 run 号不派发（不误开别组）。 */
export function openHuddleForRun(run) {
	const runId = str(run?.id) || str(run?.runId);
	if (!runId) return;
	const workflowId = str(run?.workflowId);
	const detail = { groupId: "workflow:" + runId, runId, ...(workflowId ? { workflowId } : {}) };
	window.dispatchEvent(new CustomEvent("cmc-huddle:open", { detail }));
}

export function ApprovalCard({ approval, runId, onDone, onError }) {
	const [busy, setBusy] = react.useState(false);
	const [answers, setAnswers] = react.useState({});
	const questions = parseApprovalQuestions(approval);
	const act = async (body) => {
		setBusy(true);
		try {
			await withTimeout(studioApi("POST", "runs/approve", body), REQUEST_TIMEOUT_MS);
			onDone();
		} catch (e) {
			onError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	return (0, react_jsx_runtime.jsxs)("div", { style: styles.nodeRow, role: "group", "aria-label": approval.title, children: [
		(0, react_jsx_runtime.jsx)("b", { children: approval.title }),
		approval.detail && !questions.length
			? (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: approval.detail })
			: null,
		questions.length
			? (0, react_jsx_runtime.jsxs)("form", {
				onSubmit: (event) => {
					event.preventDefault();
					void act({ runId, approvalId: approval.id, answers });
				},
				children: [
					questions.map((q, i) => {
						const qid = str(q.id) || String(i);
						return (0, react_jsx_runtime.jsxs)("label", { style: { display: "block" }, children: [
							(0, react_jsx_runtime.jsx)("span", { children: str(q.question) || str(q.header) || "请回答" }),
							(0, react_jsx_runtime.jsx)("input", {
								style: styles.input, required: true, autoComplete: "off",
								value: answers[qid] || "",
								onChange: (e) => setAnswers({ ...answers, [qid]: e.target.value }),
							}),
						] }, qid);
					}),
					(0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: "提交回答" }),
				],
			})
			: (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
				(0, react_jsx_runtime.jsx)("button", {
					type: "button", style: styles.smallButton, disabled: busy,
					onClick: () => void act({ runId, approvalId: approval.id, decision: "accept" }),
					children: "允许",
				}),
				(0, react_jsx_runtime.jsx)("button", {
					type: "button", style: styles.smallButton, disabled: busy,
					onClick: () => void act({ runId, approvalId: approval.id, decision: "decline" }),
					children: "拒绝",
				}),
			] }),
	] });
}

export function nodeDetail(run, node, handlers) {
	if (!node) return (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无步骤记录" });
	const retry = canRetryNode(run, node);
	const activity = node.activity && ACTIVE_RUN.has(node.status)
		? "正在：" + node.activity
		: node.status === "running" ? "执行中…"
		: node.status === "waiting_approval" ? "等待确认权限"
		: "";
	const modelLine = [node.model, node.effort].filter(Boolean).join(" · ");
	return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-node", "data-status": node.status, style: styles.nodeRow, children: [
		(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
			(0, react_jsx_runtime.jsx)("b", { children: `${node.ordinal ? node.ordinal + ". " : ""}${node.title || node.nodeId}` }),
			statusIndicator(node.status),
			activity ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: activity }) : null,
			modelLine ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: modelLine }) : null,
		] }),
		node.acceptance ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "验收：" + node.acceptance }) : null,
		node.instruction ? (0, react_jsx_runtime.jsxs)("details", { children: [
			(0, react_jsx_runtime.jsx)("summary", { children: "任务说明" }),
			(0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.instruction }),
		] }) : null,
		node.output ? (0, react_jsx_runtime.jsxs)("details", { children: [
			(0, react_jsx_runtime.jsx)("summary", { children: "查看输出" }),
			(0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.output }),
		] }) : null,
		node.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: node.error }) : null,
		node.status === "uncertain" ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "原请求已保留，核对后继续，不会直接重发。" }) : null,
		node.threadId || retry ? (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
			node.threadId ? (0, react_jsx_runtime.jsx)("button", {
				type: "button", style: styles.smallButton,
				onClick: () => handlers.openSession(node.threadId),
				children: "打开会话",
			}) : null,
			retry ? (0, react_jsx_runtime.jsx)("button", {
				type: "button", style: styles.smallButton, disabled: handlers.busy,
				onClick: () => handlers.retryNode(node.nodeId),
				children: node.status === "uncertain" ? "核对并继续" : "重试此步",
			}) : null,
		] }) : null,
	] });
}

export function WorkflowView({
  dagSelectedRunId, selectedRunId, error, runs, workflows, dagRuns, startingIds,
  detail, detailError, actionError, actionBusy, selectedNode, handlers, titleOf,
  loadList, loadDetail, openRun, startWorkflow, runAction, setActionError, setSelectedNodeId,
}) {
  return (
					dagSelectedRunId ? null : !selectedRunId && error && !runs ? (0, react_jsx_runtime.jsxs)("div", { children: [
						(0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }),
						(0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => void loadList(false, true), children: "重新读取" }),
					] }) : !runs && !selectedRunId ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取工作流…" })
					: (0, react_jsx_runtime.jsxs)("div", { children: [
						error ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }) : null,
						!selectedRunId && !workflows?.length && !dagRuns?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "还没有工作流。" }) : null,
						!selectedRunId && workflows?.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
							(0, react_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "已保存的工作流" }),
							workflows.map((w) => {
								const busy = Boolean(startingIds[w.id]);
								// 已有正在执行的运行：按钮直接打开它，不再与下方运行列表重复一个禁用的「运行中」。
								const activeRun = (runs || []).find((r) => r.workflowId === w.id && ACTIVE_RUN.has(r.status)) || null;
								const active = Boolean(activeRun);
								return (0, react_jsx_runtime.jsxs)("div", {
									className: "cmc-wf-run-item cmc-wf-saved-item",
									style: styles.runItem,
									children: [
										(0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-saved-main", style: { minWidth: "0" }, children: [
											(0, react_jsx_runtime.jsx)("strong", { style: { display: "block", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: w.title, children: w.title }),
											(0, react_jsx_runtime.jsx)("div", { style: { ...styles.rowMeta, display: "block", marginTop: "4px" }, children: w.projectPath || "无绑定项目" }),
										] }),
										(0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, children: [
										(0, react_jsx_runtime.jsx)("button", {
											type: "button",
											style: styles.smallButton,
											disabled: busy,
											title: activeRun ? "打开正在执行的运行" : "启动这个工作流",
											onClick: () => { if (activeRun) openRun(activeRun); else void startWorkflow(w); },
											children: busy ? "启动中…" : activeRun ? "打开运行" : "启动",
										}),
										] }),
										w.nodes.length ? <TemplatePreview workflow={w} /> : null,
									],
								}, w.id);
							}),
						] }) : null,
						!selectedRunId && runs?.length ? <div style={styles.sectionTitle}>运行记录</div> : null,
        selectedRunId ? null : runs?.length ? runs.map((run) => (0, react_jsx_runtime.jsxs)("button", {
							type: "button",
							className: "cmc-wf-run-item",
							style: { ...styles.row, ...styles.runItem, ...(selectedRunId === run.id ? styles.runItemActive : {}) },
							"aria-pressed": selectedRunId === run.id ? "true" : "false",
							onClick: () => openRun(run),
							children: [
								(0, react_jsx_runtime.jsx)("strong", { style: { display: "block", width: "100%", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: run.title, children: run.title }),
								(0, react_jsx_runtime.jsxs)("span", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
									run.workflowTitle && run.workflowTitle !== run.title ? (0, react_jsx_runtime.jsx)("span", { style: styles.badge, children: run.workflowTitle }) : null,
									statusIndicator(run.status),
									(0, react_jsx_runtime.jsx)("small", { style: styles.rowMeta, children: [
										run.progress && run.progress.total ? `${run.progress.done}/${run.progress.total} 步 · ` : "",
										timeText(run.createdAt),
										run.finishedAt ? " · 结束 " + timeText(run.finishedAt) : "",
									] }),
								] }),
							],
						}, run.id)) : workflows?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "还没有运行记录。" }) : null,
						actionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: actionError }) : null,
						selectedRunId ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-run-detail", style: styles.detailBox, "aria-live": "polite", children: [
							detailError && !detail ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError })
							: !detail ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取运行详情…" })
							: (0, react_jsx_runtime.jsxs)("div", { children: [
								(0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }, children: [
									(0, react_jsx_runtime.jsx)("strong", { style: { fontWeight: 600, fontSize: "14px", lineHeight: "1.35", overflowWrap: "anywhere", minWidth: "0" }, children: detail.goal || "运行详情" }),
									statusIndicator(detail.status),
									(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: timeText(detail.createdAt) }),
									(0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
									(0, react_jsx_runtime.jsx)("button", {
								type: "button", style: styles.smallButton,
								onClick: () => openHuddleForRun(detail),
								children: "查看协作台",
							}),
								ACTIVE_RUN.has(detail.status) ? (0, react_jsx_runtime.jsx)("button", {
										type: "button", style: styles.smallButton, disabled: actionBusy,
										onClick: () => void runAction("runs/stop", { runId: detail.id }),
										children: "停止",
									}) : null,
								] }),
								progressBar(detail),
								detail.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: detail.error }) : null,
								detailError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError }) : null,
								detail.approvals.map((approval) => (0, react_jsx_runtime.jsx)(ApprovalCard, {
									approval,
									runId: detail.id,
									onDone: () => void loadDetail(detail.id, true),
									onError: setActionError,
								}, approval.id)),
								detail.nodes.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
                    <RunGraph key={detail.id} run={detail} onSelect={setSelectedNodeId} />,
                    nodeDetail(detail, selectedNode, handlers),
								] }) : (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无步骤记录" }),
								detail.messages.length ? (0, react_jsx_runtime.jsxs)("details", { open: true, children: [
									(0, react_jsx_runtime.jsxs)("summary", { children: [
										"协作消息",
										(0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${detail.messages.length} 条` }),
									] }),
									detail.messages.map((m, i) => (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-collab-item", style: { margin: "6px 0" }, children: [
										(0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-msg-route", children: [
											(0, react_jsx_runtime.jsx)("b", { children: `${titleOf(m.from)} → ${titleOf(m.to)}` }),
											(0, react_jsx_runtime.jsx)("time", { style: styles.rowMeta, children: timeText(m.createdAt) }),
										] }),
										(0, react_jsx_runtime.jsx)("div", { className: "cmc-wf-collab-body", children: m.text }),
									] }, m.id || String(i))),
								] }) : null,
							] }),
						] }) : null,
					] })
  );
}
