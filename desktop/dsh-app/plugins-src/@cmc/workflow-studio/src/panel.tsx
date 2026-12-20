// @cmc/workflow-studio — 工作台主面板与宿主右侧页签/页脚触发器壳。
declare const __ZCODE_WORKFLOW_CSS__: string;

import {
  react, react_jsx_runtime, hostBus, preservedState,
  RUNS_PER_WORKFLOW, ACTIVE_RUN, LIST_POLL_MS, DETAIL_POLL_MS, REQUEST_TIMEOUT_MS, RUNS_CONCURRENCY,
  AUTOMATION_TAB_TITLE, AUTOMATION_OPEN_RIGHT_EVENT, AUTOMATION_PANEL_CSS,
  WfRefreshIcon, styles, str, errorText, withTimeout, mapWithConcurrency,
  studioApi, automationApi, consumePreservedOpenTarget, openAutomationRightPanel,
  normalizeWorkflowOpenDetail, tabForOpenDetail,
} from './shared';
import {
  newStartRequestId, startBodyFor, normalizeWorkflows, normalizeRuns, normalizeRunDetail,
  activeNodes, WorkflowView,
} from './workflow';
import {
  DAG_ACTIVE_RUN, normalizeDagCatalog, normalizeDagRuns, normalizeDagDetail,
  draftFromDagRun, newDagRequestId, DagComposer, DagRunsView,
} from './dag';
import {
  normalizeAutomations, normalizeAutomationSourceErrors, normalizeAutomationModels,
  normalizeAutomationTargets, newUuid, runNowBodyFor, AutomationList,
} from './automation';

export function WorkflowStudioPanel(props) {
	// 原生右侧页签正文：宿主控制显隐（active=false 时不发任何列表/轮询请求）。
	const active = props?.active !== false;
	const [workflows, setWorkflows] = react.useState(null);
	const [runs, setRuns] = react.useState(null);
	const [error, setError] = react.useState("");
	const [selectedRunId, setSelectedRunId] = react.useState(preservedState.selectedRunId);
	const [detail, setDetail] = react.useState(null);
	const [detailError, setDetailError] = react.useState("");
	const [selectedNodeId, setSelectedNodeId] = react.useState("");
	const [actionBusy, setActionBusy] = react.useState(false);
	const [actionError, setActionError] = react.useState("");
	const [startingIds, setStartingIds] = react.useState({});
	const listTicketRef = react.useRef(0);
	const listFlightRef = react.useRef(0);
	const detailTicketRef = react.useRef(0);
	const startRequestIdsRef = react.useRef(null);
	const [dagComposerOpen, setDagComposerOpen] = react.useState(preservedState.dagComposerOpen);
	const [dagComposerMounted, setDagComposerMounted] = react.useState(preservedState.dagComposerMounted);
	const [dagSeed, setDagSeed] = react.useState(preservedState.dagSeed);
	const [dagSeedNonce, setDagSeedNonce] = react.useState(preservedState.dagSeedNonce);
	const [dagCatalog, setDagCatalog] = react.useState(null);
	const [dagCatalogError, setDagCatalogError] = react.useState("");
	const [dagRuns, setDagRuns] = react.useState(null);
	const [dagRunsError, setDagRunsError] = react.useState("");
	const [dagSelectedRunId, setDagSelectedRunId] = react.useState(preservedState.dagSelectedRunId);
	const [dagDetail, setDagDetail] = react.useState(null);
	const [dagDetailError, setDagDetailError] = react.useState("");
	const [dagBusy, setDagBusy] = react.useState(false);
	const [dagActionError, setDagActionError] = react.useState("");
	const dagCatalogTicketRef = react.useRef(0);
	const dagRunsTicketRef = react.useRef(0);
	const dagDetailTicketRef = react.useRef(0);
	const dagRequestRef = react.useRef(null);
	const [tab, setTab] = react.useState(preservedState.tab);
	const [automations, setAutomations] = react.useState(null);
	const [automationsError, setAutomationsError] = react.useState("");
	const [automationSourceErrors, setAutomationSourceErrors] = react.useState([]);
	const [automationFilter, setAutomationFilter] = react.useState(preservedState.automationFilter);
	const [automationBusyIds, setAutomationBusyIds] = react.useState({});
	const [automationBusy, setAutomationBusy] = react.useState(false);
	const [automationActionError, setAutomationActionError] = react.useState("");
	const [automationNotice, setAutomationNotice] = react.useState("");
	const [automationConfirmDeleteId, setAutomationConfirmDeleteId] = react.useState("");
	const [autoComposerOpen, setAutoComposerOpen] = react.useState(preservedState.autoComposerOpen);
	const [autoComposerMounted, setAutoComposerMounted] = react.useState(preservedState.autoComposerMounted);
	const [autoSeedTask, setAutoSeedTask] = react.useState(preservedState.autoSeedTask);
	const [autoSeedNonce, setAutoSeedNonce] = react.useState(preservedState.autoSeedNonce);
	const [autoTargets, setAutoTargets] = react.useState(null);
	const [autoTargetsError, setAutoTargetsError] = react.useState("");
	const [autoModels, setAutoModels] = react.useState([]);
	const autoListTicketRef = react.useRef(0);
	const autoTargetsTicketRef = react.useRef(0);
	const autoTargetsFlightRef = react.useRef(false);
	const autoModelsLoadedRef = react.useRef(false);
	const autoRunRequestIdsRef = react.useRef(null);

	const loadDetail = react.useCallback(async (runId, keep) => {
		const ticket = ++detailTicketRef.current;
		try {
			const payload = await withTimeout(studioApi("GET", "runs/detail?runId=" + encodeURIComponent(runId)), REQUEST_TIMEOUT_MS);
			if (ticket !== detailTicketRef.current) return;
			const normalized = normalizeRunDetail(payload);
			if (!normalized) throw new Error("运行不存在");
			setDetail(normalized);
			setDetailError("");
			setSelectedNodeId((prev) => {
				if (prev && normalized.nodes.some((n) => n.nodeId === prev)) return prev;
				const preferred = activeNodes(normalized)[0]
					|| normalized.nodes.find((n) => n.status === "failed")
					|| normalized.nodes[0];
				return preferred ? preferred.nodeId : "";
			});
		} catch (e) {
			if (ticket !== detailTicketRef.current) return;
			if (!keep) setDetail(null);
			setDetailError(errorText(e));
		}
	}, []);

	const loadList = react.useCallback(async (keep, force) => {
		// 轮询/可见性自动刷新不与在途请求叠加；用户显式打开、重新读取与动作后刷新才强制发新一轮。
		if (listFlightRef.current && !force) return;
		const ticket = ++listTicketRef.current;
		listFlightRef.current = ticket;
		try {
			const payload = await withTimeout(studioApi("GET", "workflows"), REQUEST_TIMEOUT_MS);
			if (ticket !== listTicketRef.current) return;
			const list = normalizeWorkflows(payload);
			setWorkflows(list);
			setError("");
			// 实例列表跨工作流：逐个工作流读它的 runs（列表行不带节点），有界并发分批读。
			const perWorkflow = await mapWithConcurrency(list, RUNS_CONCURRENCY, async (w) => {
				try {
					const data = await withTimeout(studioApi("GET", "runs?workflowId=" + encodeURIComponent(w.id) + "&limit=" + RUNS_PER_WORKFLOW), REQUEST_TIMEOUT_MS);
					return normalizeRuns(data, w.title);
				} catch {
					return [];
				}
			});
			if (ticket !== listTicketRef.current) return;
			const all = perWorkflow.flat().sort((a, b) => {
				// 正在执行的运行置顶，其余按最近更新（无更新时间回退创建时间）倒序，
				// 避免当前运行埋在历史列表里找不到。
				const activeTier = (run) => ACTIVE_RUN.has(run.status) ? 0 : 1;
				const ta = Date.parse(a.updatedAt || a.createdAt || "") || 0;
				const tb = Date.parse(b.updatedAt || b.createdAt || "") || 0;
				return activeTier(a) - activeTier(b) || tb - ta;
			});
			setRuns(all);
		} catch (e) {
			if (ticket !== listTicketRef.current) return;
			setError(errorText(e));
			if (!keep) { setWorkflows(null); setRuns(null); }
		} finally {
			if (listFlightRef.current === ticket) listFlightRef.current = 0;
		}
	}, []);

	const loadDagCatalog = react.useCallback(async () => {
		const ticket = ++dagCatalogTicketRef.current;
		try {
			const payload = await withTimeout(studioApi("GET", "dag/catalog"), REQUEST_TIMEOUT_MS);
			if (ticket !== dagCatalogTicketRef.current) return;
			setDagCatalog(normalizeDagCatalog(payload));
			setDagCatalogError("");
		} catch (e) {
			if (ticket !== dagCatalogTicketRef.current) return;
			setDagCatalogError(errorText(e));
		}
	}, []);

	const loadDagRuns = react.useCallback(async (keep) => {
		const ticket = ++dagRunsTicketRef.current;
		try {
			const payload = await withTimeout(studioApi("GET", "dag/runs"), REQUEST_TIMEOUT_MS);
			if (ticket !== dagRunsTicketRef.current) return;
			const list = normalizeDagRuns(payload);
			list.sort((a, b) => {
				const activeA = DAG_ACTIVE_RUN.has(a.status) ? 0 : 1;
				const activeB = DAG_ACTIVE_RUN.has(b.status) ? 0 : 1;
				return activeA - activeB || (Date.parse(b.updatedAt || b.createdAt || "") || 0) - (Date.parse(a.updatedAt || a.createdAt || "") || 0);
			});
			setDagRuns(list);
			setDagRunsError("");
		} catch (e) {
			if (ticket !== dagRunsTicketRef.current) return;
			setDagRunsError(errorText(e));
			if (!keep) setDagRuns(null);
		}
	}, []);

	const loadDagDetail = react.useCallback(async (runId, keep) => {
		const ticket = ++dagDetailTicketRef.current;
		try {
			const payload = await withTimeout(studioApi("GET", "dag/detail?runId=" + encodeURIComponent(runId)), REQUEST_TIMEOUT_MS);
			if (ticket !== dagDetailTicketRef.current) return;
			const normalized = normalizeDagDetail(payload);
			if (!normalized) throw new Error("运行不存在");
			setDagDetail(normalized);
			setDagDetailError("");
		} catch (e) {
			if (ticket !== dagDetailTicketRef.current) return;
			if (!keep) setDagDetail(null);
			setDagDetailError(errorText(e));
		}
	}, []);

	const loadAutomations = react.useCallback(async (keep) => {
		const ticket = ++autoListTicketRef.current;
		try {
			const payload = await withTimeout(automationApi("GET", ""), REQUEST_TIMEOUT_MS);
			if (ticket !== autoListTicketRef.current) return;
			setAutomations(normalizeAutomations(payload));
			setAutomationSourceErrors(normalizeAutomationSourceErrors(payload));
			setAutomationsError("");
		} catch (e) {
			if (ticket !== autoListTicketRef.current) return;
			setAutomationsError(errorText(e));
			if (!keep) setAutomations(null);
		}
	}, []);

	const loadAutomationTargets = react.useCallback(async (query) => {
		if (autoTargetsFlightRef.current) return;
		autoTargetsFlightRef.current = true;
		const ticket = ++autoTargetsTicketRef.current;
		try {
			const q = str(query).trim();
			const path = "/targets?limit=60" + (q ? "&q=" + encodeURIComponent(q) : "");
			const payload = await withTimeout(automationApi("GET", path), REQUEST_TIMEOUT_MS);
			if (ticket !== autoTargetsTicketRef.current) return;
			setAutoTargets(normalizeAutomationTargets(payload));
			setAutoTargetsError("");
		} catch (e) {
			if (ticket === autoTargetsTicketRef.current) setAutoTargetsError(errorText(e));
		} finally {
			autoTargetsFlightRef.current = false;
		}
	}, []);

	const loadAutomationModels = react.useCallback(async () => {
		if (autoModelsLoadedRef.current) return;
		try {
			const payload = await withTimeout(automationApi("GET", "?harness=zcode"), REQUEST_TIMEOUT_MS);
			const models = normalizeAutomationModels(payload);
			if (models.length) {
				setAutoModels(models);
				autoModelsLoadedRef.current = true;
			}
		} catch {}
	}, []);

	const setAutomationTaskBusy = (id, busy) => setAutomationBusyIds((prev) => {
		const nextState = { ...prev };
		if (busy) nextState[id] = true;
		else delete nextState[id];
		return nextState;
	});

	// 原生页签正文挂载后由下方 effect 按 active/当前页签读数；未挂载时的深链由 apply 中继预置。
	// 桌面菜单/管理入口经 cmc:open-panel {kind:'workflows'} 打开同一原生页签（统一入口）。
	react.useEffect(() => {
		const onOpenPanel = (event) => {
			if (event.detail?.kind !== "workflows") return;
			// 已挂载正文实时处理同一深链；apply 中继为冷挂载预置的目标在此消费掉，避免挂载后重复读详情。
			consumePreservedOpenTarget();
			// 外部工作流深链（workflowId/runId）强制工作流页签；普通打开回默认定时任务页签。
			setTab(tabForOpenDetail(event.detail));
			// 带 runId（Dot 回执/协作台返回）：不等列表、直接读 runs/detail 精确打开本次运行；
			// 详情失败留在详情区报错可重试，不回退选别的运行。无 runId 仍只开泛列表。
			const target = normalizeWorkflowOpenDetail(event.detail);
			if (target.runId) {
				setDagSelectedRunId("");
				setSelectedRunId(target.runId);
				setDetail(null);
				setDetailError("");
				setActionError("");
				setSelectedNodeId("");
				void loadDetail(target.runId, false);
			}
		};
		return hostBus().onPanel(['workflows'], onOpenPanel);
	}, [loadDetail]);
	// 页签切换/卸载保留：把当前页签、选中运行与两个表单的开合状态同步到模块级（卸载后冷恢复用）。
	react.useEffect(() => {
		preservedState.tab = tab;
		preservedState.selectedRunId = selectedRunId;
		preservedState.dagSelectedRunId = dagSelectedRunId;
		preservedState.dagComposerOpen = dagComposerOpen;
		preservedState.dagComposerMounted = dagComposerMounted;
		preservedState.dagSeed = dagSeed;
		preservedState.dagSeedNonce = dagSeedNonce;
		preservedState.autoComposerOpen = autoComposerOpen;
		preservedState.autoComposerMounted = autoComposerMounted;
		preservedState.autoSeedTask = autoSeedTask;
		preservedState.autoSeedNonce = autoSeedNonce;
		preservedState.automationFilter = automationFilter;
	}, [tab, selectedRunId, dagSelectedRunId, dagComposerOpen, dagComposerMounted, dagSeed, dagSeedNonce, autoComposerOpen, autoComposerMounted, autoSeedTask, autoSeedNonce, automationFilter]);

	// 页脚普通打开（open-right{tab}）：已挂载时切回指定页签；深链预置目标一并消费（由 open-panel 处理）。
	react.useEffect(() => {
		const onOpenRight = (event) => {
			const targetTab = event.detail?.tab;
			if (targetTab === "automations" || targetTab === "workflows") {
				consumePreservedOpenTarget();
				setTab(targetTab);
			}
		};
		window.addEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
		return () => window.removeEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
	}, []);

	// 冷挂载消费 apply 中继预置的深链：强制工作流页签并精确打开目标运行（不等列表）。
	react.useEffect(() => {
		if (!active) return;
		const pending = consumePreservedOpenTarget();
		if (!pending) return;
		setTab("workflows");
		if (pending.runId) {
			setDagSelectedRunId("");
			setSelectedRunId(pending.runId);
			setDetail(null);
			setDetailError("");
			setActionError("");
			setSelectedNodeId("");
			void loadDetail(pending.runId, false);
		}
	}, [active, loadDetail]);

	// 只读当前页签的数据：页签可见（active）且页面选中时才加载并低频轮询，未选中页面零请求。
	react.useEffect(() => {
		if (!active) return;
		const loadCurrent = (force) => {
			if (tab === "automations") {
				void loadAutomations(true);
				void loadAutomationTargets("");
			} else {
				void loadList(true, force);
				void loadDagRuns(true);
			}
		};
		loadCurrent(true);
		const timer = setInterval(() => { if (!document.hidden) loadCurrent(false); }, LIST_POLL_MS);
		const onVisible = () => { if (!document.hidden) loadCurrent(false); };
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [active, tab, loadList, loadDagRuns, loadAutomations, loadAutomationTargets]);

	// 编排表单跨卸载保留展开时，目录状态已重置：展开且无目录才补拉（收起不拉）。
	react.useEffect(() => {
		if (active && dagComposerMounted && dagComposerOpen && !dagCatalog) void loadDagCatalog();
	}, [active, dagComposerMounted, dagComposerOpen, dagCatalog, loadDagCatalog]);

	// 编排详情轮询只跟打开的活跃运行（queued/running/blocked），终态停。只更新数据，不移焦点、不动草稿。
	react.useEffect(() => {
		if (!active || tab !== "workflows" || !dagSelectedRunId || !dagDetail || !DAG_ACTIVE_RUN.has(dagDetail.status)) return;
		const timer = setInterval(() => { if (!document.hidden) void loadDagDetail(dagSelectedRunId, true); }, DETAIL_POLL_MS);
		return () => clearInterval(timer);
	}, [active, tab, dagSelectedRunId, dagDetail?.status, loadDagDetail]);

	// 详情轮询只跟当前打开的活跃运行；终态跑停下来，列表刷新接管。
	react.useEffect(() => {
		if (!active || tab !== "workflows" || !selectedRunId || !detail || !ACTIVE_RUN.has(detail.status)) return;
		const timer = setInterval(() => { if (!document.hidden) void loadDetail(selectedRunId, true); }, DETAIL_POLL_MS);
		return () => clearInterval(timer);
	}, [active, tab, selectedRunId, detail, loadDetail]);

	const openSession = (sessionId) => {
		hostBus().emit('cmc:open-session', {sessionId});
	};

	const openDagRun = (run) => {
    listScroll.current = scrollPaneRef.current?.scrollTop || 0;
		setDagSelectedRunId(run.id);
		setDagDetail(null);
		setDagDetailError("");
		setDagActionError("");
		setSelectedRunId("");
		void loadDagDetail(run.id, false);
	};

	const toggleDagComposer = () => {
		const next = !dagComposerOpen;
		setDagComposerOpen(next);
		if (next) setDagComposerMounted(true);
	};

	const reuseDagRun = (run) => {
		if (!run) return;
		setDagSeed(draftFromDagRun(run, dagCatalog));
		setDagSeedNonce((prev) => prev + 1);
		setDagComposerMounted(true);
		setDagComposerOpen(true);
		setDagActionError("");
	};

	const startDagComposer = async (bodyCore) => {
		if (dagBusy) return;
		const fingerprint = JSON.stringify(bodyCore);
		if (!dagRequestRef.current || dagRequestRef.current.fingerprint !== fingerprint) {
			dagRequestRef.current = { fingerprint, requestId: newDagRequestId() };
		}
		const { requestId } = dagRequestRef.current;
		setDagBusy(true);
		setDagActionError("");
		try {
			const payload = await withTimeout(studioApi("POST", "dag/start", {
				parentId: bodyCore.parentId, requestId, title: bodyCore.title, wakeOn: bodyCore.wakeOn, nodes: bodyCore.nodes,
			}), REQUEST_TIMEOUT_MS);
			dagRequestRef.current = null;
			const normalized = normalizeDagDetail(payload);
			const runId = normalized?.id || str(payload?.run?.id) || str(payload?.id);
			setDagComposerOpen(false);
			if (runId) {
				setDagSelectedRunId(runId);
				setSelectedRunId("");
				setDagDetailError("");
				if (normalized) setDagDetail(normalized);
				else { setDagDetail(null); void loadDagDetail(runId, false); }
			}
			void loadDagRuns(true);
		} catch (e) {
			setDagActionError(errorText(e));
		} finally {
			setDagBusy(false);
		}
	};

	const stopDagRun = async (runId) => {
		if (dagBusy || !runId) return;
		setDagBusy(true);
		setDagActionError("");
		try {
			const payload = await withTimeout(studioApi("POST", "dag/stop", { runId }), REQUEST_TIMEOUT_MS);
			const normalized = normalizeDagDetail(payload);
			if (normalized && normalized.id === dagSelectedRunId) setDagDetail(normalized);
			else if (dagSelectedRunId) await loadDagDetail(dagSelectedRunId, true);
			void loadDagRuns(true);
		} catch (e) {
			setDagActionError(errorText(e));
		} finally {
			setDagBusy(false);
		}
	};

	const openRun = (run) => {
    listScroll.current = scrollPaneRef.current?.scrollTop || 0;
		setDagSelectedRunId("");
		setSelectedRunId(run.id);
		setDetail(null);
		setDetailError("");
		setActionError("");
		setSelectedNodeId("");
		void loadDetail(run.id, false);
	};

	const runAction = async (path, body) => {
		setActionBusy(true);
		setActionError("");
		try {
			const payload = await withTimeout(studioApi("POST", path, body), REQUEST_TIMEOUT_MS);
			const normalized = normalizeRunDetail(payload);
			if (normalized && normalized.id === selectedRunId) {
				setDetail(normalized);
				setSelectedNodeId((prev) => prev && normalized.nodes.some((n) => n.nodeId === prev)
					? prev
					: (activeNodes(normalized)[0]?.nodeId || prev));
			} else if (selectedRunId) {
				await loadDetail(selectedRunId, true);
			}
			void loadList(true, true);
		} catch (e) {
			setActionError(errorText(e));
		} finally {
			setActionBusy(false);
		}
	};

	// 仅显式点击「启动」才发 runs/start。requestId 按工作流暂存：超时等失败时复用同一 ID
	// 重试（服务端按 ID 幂等返回已建 run，不会建第二个），确认启动成功后才清掉换新 ID。
	const startWorkflow = async (workflow) => {
		if (!workflow?.id || startingIds[workflow.id]) return;
		if (!startRequestIdsRef.current) startRequestIdsRef.current = {};
		const requestIds = startRequestIdsRef.current;
		if (!requestIds[workflow.id]) requestIds[workflow.id] = newStartRequestId();
		const requestId = requestIds[workflow.id];
		setStartingIds((prev) => ({ ...prev, [workflow.id]: true }));
		setActionError("");
		try {
			const payload = await withTimeout(studioApi("POST", "runs/start", startBodyFor(workflow, requestId)), REQUEST_TIMEOUT_MS);
			delete requestIds[workflow.id];
			const normalized = normalizeRunDetail(payload);
			const runId = normalized?.id || (typeof payload?.id === "string" ? payload.id : "");
			if (runId) {
				setDagSelectedRunId("");
          setSelectedRunId(runId);
				setDetailError("");
				if (normalized) {
					setDetail(normalized);
					setSelectedNodeId(activeNodes(normalized)[0]?.nodeId || normalized.nodes[0]?.nodeId || "");
				} else {
					setDetail(null);
					void loadDetail(runId, false);
				}
			}
			void loadList(true, true);
		} catch (e) {
			setActionError(errorText(e));
		} finally {
			setStartingIds((prev) => {
				const nextState = { ...prev };
				delete nextState[workflow.id];
				return nextState;
			});
		}
	};

	const openAutomationComposer = (task) => {
		setAutoSeedTask(task || null);
		setAutoSeedNonce((prev) => prev + 1);
		setAutoComposerMounted(true);
		setAutoComposerOpen(true);
		setAutomationActionError("");
		setAutomationNotice("");
		void loadAutomationTargets("");
		if (task?.harness === "zcode") void loadAutomationModels();
	};

	const submitAutomation = async (body) => {
		if (automationBusy) return;
		const editing = autoSeedTask;
		if (editing && !Object.keys(body).length) {
			setAutoComposerOpen(false);
			return;
		}
		setAutomationBusy(true);
		setAutomationActionError("");
		setAutomationNotice("");
		try {
			if (editing) {
				await withTimeout(automationApi("PATCH", "/" + encodeURIComponent(editing.id), body), REQUEST_TIMEOUT_MS);
			} else {
				await withTimeout(automationApi("POST", "", body), REQUEST_TIMEOUT_MS);
			}
			setAutoComposerOpen(false);
			void loadAutomations(true);
		} catch (e) {
			setAutomationActionError(errorText(e));
		} finally {
			setAutomationBusy(false);
		}
	};

	const toggleAutomation = async (task) => {
		if (!task?.id || automationBusyIds[task.id]) return;
		const nextStatus = task.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
		setAutomationTaskBusy(task.id, true);
		setAutomationActionError("");
		setAutomationNotice("");
		try {
			await withTimeout(automationApi("PATCH", "/" + encodeURIComponent(task.id), { status: nextStatus }), REQUEST_TIMEOUT_MS);
			void loadAutomations(true);
		} catch (e) {
			setAutomationActionError(errorText(e));
		} finally {
			setAutomationTaskBusy(task.id, false);
		}
	};

	// 立即运行：requestId 按任务暂存，超时等未确认失败时复用同一 ID（服务端按 ID 去重），成功后才换新。
	const runAutomationNow = async (task) => {
		if (!task?.id || automationBusyIds[task.id]) return;
		if (!autoRunRequestIdsRef.current) autoRunRequestIdsRef.current = {};
		const requestIds = autoRunRequestIdsRef.current;
		if (!requestIds[task.id]) requestIds[task.id] = newUuid();
		const requestId = requestIds[task.id];
		setAutomationTaskBusy(task.id, true);
		setAutomationActionError("");
		setAutomationNotice("");
		try {
			const payload = await withTimeout(
				automationApi("POST", "/" + encodeURIComponent(task.id) + "/run", runNowBodyFor(task, requestId)),
				REQUEST_TIMEOUT_MS,
			);
			delete requestIds[task.id];
			setAutomationNotice(str(payload?.message) || "已发送到执行会话");
			void loadAutomations(true);
		} catch (e) {
			setAutomationActionError(errorText(e));
			void loadAutomations(true);
		} finally {
			setAutomationTaskBusy(task.id, false);
		}
	};

	const deleteAutomationTask = async (task) => {
		if (!task?.id || automationBusyIds[task.id]) return;
		setAutomationTaskBusy(task.id, true);
		setAutomationActionError("");
		setAutomationNotice("");
		try {
			await withTimeout(automationApi("DELETE", "/" + encodeURIComponent(task.id)), REQUEST_TIMEOUT_MS);
			setAutomationConfirmDeleteId("");
			setAutomationNotice("定时任务已删除");
			void loadAutomations(true);
		} catch (e) {
			setAutomationActionError(errorText(e));
		} finally {
			setAutomationTaskBusy(task.id, false);
		}
	};

	const handlers = {
		openSession,
		busy: actionBusy,
		retryNode: (nodeId) => { if (detail) void runAction("runs/retry", { runId: detail.id, nodeId }); },
	};

	const titleOf = (id) => detail?.nodes.find((n) => n.nodeId === id)?.title || id || "未知步骤";
	const dagRunningCount = (dagRuns || []).filter((r) => DAG_ACTIVE_RUN.has(r.status)).length;
	const selectedNode = detail?.nodes.find((n) => n.nodeId === selectedNodeId)
		|| activeNodes(detail)[0]
		|| detail?.nodes.find((n) => n.status === "failed")
		|| detail?.nodes[0]
		|| null;

	// 内容区滚动保留（追加在既有 hooks 之后，不移动既有槽位）：外壳固定标题/页签，滚动只发生在内容区。
	const scrollPaneRef = react.useRef(null);
	react.useEffect(() => {
		if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = preservedState.scrollTop;
	}, []);
	const runKey = selectedRunId || dagSelectedRunId;
  const listScroll = react.useRef(0);
  const previousRun = react.useRef(runKey);
  react.useEffect(() => {
    if (previousRun.current === runKey) return;
    previousRun.current = runKey;
    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = runKey ? 0 : listScroll.current;
  }, [runKey]);
  const backToList = () => {
    setSelectedRunId("");
    setDagSelectedRunId("");
    setActionError("");
    setDagActionError("");
  };
  const titleSummary = tab === "automations"
		? (automations ? automations.length + " 个定时任务" : "")
		: (workflows ? workflows.length + " 个工作流" : "");
	const refreshTitle = () => {
		if (tab === "automations") {
			void loadAutomations(true);
			void loadAutomationTargets("");
		} else {
			void loadList(false, true);
			void loadDagRuns(true);
			if (selectedRunId) void loadDetail(selectedRunId, true);
			if (dagSelectedRunId) void loadDagDetail(dagSelectedRunId, true);
		}
	};

	return (0, react_jsx_runtime.jsxs)("div", {
		className: "cmc-wf-panel",
		style: styles.panelRoot,
		children: [
					(0, react_jsx_runtime.jsxs)("header", { style: styles.topBar, children: [
						(0, react_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "自动化" }),
						titleSummary ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-wf-title-summary", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: titleSummary }) : null,
						(0, react_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", className: "cmc-wf-icon-btn", style: styles.iconButton,
							"aria-label": "刷新自动化", title: "刷新自动化",
							onClick: refreshTitle,
							children: (0, react_jsx_runtime.jsx)(WfRefreshIcon, {}),
						}),
					] }),
					(0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-tabs", style: styles.tabRow, role: "tablist", "aria-label": "自动化分类", children: [
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", role: "tab",
							style: tab === "automations" ? { ...styles.tabButton, ...styles.tabButtonActive } : styles.tabButton,
							"aria-selected": tab === "automations" ? "true" : "false",
							onClick: () => setTab("automations"),
							children: "定时任务",
						}),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button", role: "tab",
							style: tab === "workflows" ? { ...styles.tabButton, ...styles.tabButtonActive } : styles.tabButton,
							"aria-selected": tab === "workflows" ? "true" : "false",
							onClick: () => setTab("workflows"),
							children: "工作流",
						}),
					] }),
					(0, react_jsx_runtime.jsxs)("div", {
						ref: scrollPaneRef,
						style: styles.scrollPane,
						onScroll: (e) => { preservedState.scrollTop = e?.currentTarget?.scrollTop ?? preservedState.scrollTop; },
						children: [
					tab === "workflows" ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-toolbar", style: { ...styles.contentPad, paddingBottom: "0px" }, children: [
						(0, react_jsx_runtime.jsx)("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" }, children: [
							runKey && !dagComposerOpen ? <button type="button" style={styles.smallButton} onClick={backToList}>‹ 返回工作流</button> : null,
(0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
							(0, react_jsx_runtime.jsx)("button", {
								type: "button", style: styles.smallButton,
								"aria-expanded": dagComposerOpen ? "true" : "false",
								"aria-controls": "dag-composer",
								onClick: toggleDagComposer,
								children: dagComposerOpen ? "收起编排" : "新建编排",
							}),
						] }),
					] }) : null,
					dagComposerMounted ? (0, react_jsx_runtime.jsxs)("div", { hidden: !dagComposerOpen, style: styles.contentPad, children: [
						dagCatalogError && dagCatalog ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagCatalogError }) : null,
						dagActionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagActionError }) : null,
						(0, react_jsx_runtime.jsx)(DagComposer, {
							catalog: dagCatalog,
							catalogError: dagCatalogError,
							busy: dagBusy,
							initialDraft: dagSeed,
							heading: dagSeed ? "编辑编排" : "新建编排",
							onReload: () => void loadDagCatalog(),
							onStart: (body) => void startDagComposer(body),
						}, dagSeedNonce),
					] }) : null,
					tab === "workflows" ? (0, react_jsx_runtime.jsxs)("div", { hidden: dagComposerOpen, style: styles.contentPad, children: [
						(0, react_jsx_runtime.jsx)(WorkflowView, {
							dagSelectedRunId, selectedRunId, error, runs, workflows, dagRuns, startingIds,
							detail, detailError, actionError, actionBusy, selectedNode, handlers, titleOf,
							loadList, loadDetail, openRun, startWorkflow, runAction, setActionError, setSelectedNodeId,
						}),
						(0, react_jsx_runtime.jsx)(DagRunsView, {
							selectedRunId, dagRunningCount, dagComposerOpen, dagActionError, dagRunsError, dagSelectedRunId,
							dagRuns, dagDetailError, dagDetail, dagBusy,
							loadDagRuns, loadDagDetail, openDagRun, reuseDagRun, stopDagRun,
						}),
					] }) : (0, react_jsx_runtime.jsx)(AutomationList, {
					tasks: automations, loadingError: automationsError, sourceErrors: automationSourceErrors,
					filter: automationFilter,
					onFilterChange: setAutomationFilter,
					busyIds: automationBusyIds, confirmDeleteId: automationConfirmDeleteId,
					actionError: automationActionError, notice: automationNotice,
					onRefresh: () => { void loadAutomations(true); void loadAutomationTargets(""); },
					onCreate: () => openAutomationComposer(null),
					onToggle: (task) => void toggleAutomation(task),
					onEdit: (task) => openAutomationComposer(task),
					onRun: (task) => void runAutomationNow(task),
					onAskDelete: (task) => setAutomationConfirmDeleteId(task.id),
					onCancelDelete: () => setAutomationConfirmDeleteId(""),
					onConfirmDelete: (task) => void deleteAutomationTask(task),
					composerMounted: autoComposerMounted, composerOpen: autoComposerOpen,
					composerTask: autoSeedTask, composerNonce: autoSeedNonce,
					targets: autoTargets, targetsError: autoTargetsError, models: autoModels,
					composerBusy: automationBusy,
					onSearchTargets: (q) => void loadAutomationTargets(q),
					onNeedModels: () => void loadAutomationModels(),
					onComposerSubmit: (body) => void submitAutomation(body),
					onComposerCancel: () => setAutoComposerOpen(false),
				}),
				] }),
				(0, react_jsx_runtime.jsx)("style", { children: AUTOMATION_PANEL_CSS + "\n" + __ZCODE_WORKFLOW_CSS__ }),
		],
	});
}


/**
 * 原生右侧面板外壳（sidebar-right 原生页签，唯一界面）：
 * 正文体就是自动化面板本身，不另造悬浮框/遮罩；面板始终嵌入宿主原生可调宽侧栏，
 * 组件不卸载、表单/选中/滚动原样保留。所有入口（页脚、cmc:open-panel）都经 open-right
 * 打开/聚焦这个原生页签。
 */
export function AutomationRightBody(props) {
	const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : undefined;
	const tabActive = tabInfo?.tab?.visible !== false;
	const shellRef = react.useRef(null);
	react.useEffect(() => {
		if (shellRef.current) shellRef.current.scrollTop = preservedState.scrollTop;
	}, []);
	return (0, react_jsx_runtime.jsx)("div", {
		ref: shellRef,
		className: "cmc-workflow-studio-right",
		style: styles.rightShell,
		onScroll: (e) => { preservedState.scrollTop = e?.currentTarget?.scrollTop ?? preservedState.scrollTop; },
		children: (0, react_jsx_runtime.jsx)(WorkflowStudioPanel, {
			active: tabActive,
		}),
	});
}

/** 页签标题：静态「自动化」（与页签类型定义一致，插槽缺失时宿主回退到页签记录标题）。 */
export function AutomationRightTabTitle() {
	return (0, react_jsx_runtime.jsx)("span", { children: AUTOMATION_TAB_TITLE });
}

/** 页脚入口（sidebar.footer.action）：只打开/聚焦原生右侧页签并回默认定时任务页签，不渲染弹窗、不抢焦点、不发请求。 */
export function WorkflowStudioTrigger() {
	return (0, react_jsx_runtime.jsx)("button", {
		type: "button",
		style: styles.trigger,
		title: "自动化，定时任务与工作流",
		"aria-label": "自动化",
		onClick: () => {
			preservedState.tab = "automations";
			preservedState.openTarget = null;
			openAutomationRightPanel({ tab: "automations" });
		},
		children: (0, react_jsx_runtime.jsx)("span", { children: "自动化" }),
	});
}
