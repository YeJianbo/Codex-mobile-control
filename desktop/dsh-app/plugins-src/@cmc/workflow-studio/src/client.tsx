// @cmc/workflow-studio — 「自动化」DSH 原生前端插件（ID 沿用工作流插件）。
//
// 唯一界面是 DSH 原生右侧页签（kind cmcAutomation，sidebarRightTabs 单例，
// 正文/标题走 sidebar.right.pane.tab(/title) 键控插槽，与 @cmc/assistant 同形态）：
// 页脚「自动化」入口只开/聚焦这同一原生页签，页签内顶部双页签：定时任务 / 工作流。
// 普通打开默认定时任务页签；外部 cmc:open-panel 带 workflowId/runId（Dot 启动回执）
// 强制工作流页签并精确打开本次运行——页签未挂载时 apply 注册阶段先接住事件、
// 预置页签与目标，冷挂载首帧消费。面板始终嵌入 DSH 原生可调宽侧栏，组件不卸载、
// 表单草稿/选中/滚动保留；页签不可见或页面未选中时不发列表请求。
// 工作流数据全走网关已有的 console-management 转发：
//   GET  workflow-studio/workflows                 工作流列表
//   GET  workflow-studio/runs?workflowId=<id>       某工作流的运行实例（列表行无节点）
//   GET  workflow-studio/runs/detail?runId=<id>     节点/进度/审批/协作消息
//   POST workflow-studio/runs/start                 {workflowId, requestId, expectedProjectPath} 仅用户点击启动时发；requestId 稳定复用至确认成功，expectedProjectPath 沿用工作流绑定的项目（空=无项目）
//   POST workflow-studio/runs/approve               {runId, approvalId, decision:"accept"|"decline"} 或 {runId, approvalId, answers}
//   POST workflow-studio/runs/retry                 {runId, nodeId}
//   POST workflow-studio/runs/stop                  {runId}
// 编排（dag/）: GET dag/catalog（父会话/模型/类型） · GET dag/runs · POST dag/start
//   {parentId,requestId,title,wakeOn,nodes} · GET dag/detail?runId= · POST dag/stop {runId}。
// 定时任务走网关直连 /api/automations（automationApi，与 studioApi 同通道、不同前缀）：
//   GET    /api/automations                         {automations,errors,models?}（models 仅 ?harness=zcode 时返回）
//   GET    /api/automations/targets?limit=60[&q=][&harness=]  {threads,hasMore} 目标会话目录
//   POST   /api/automations                         AutomationEdit 新建
//   PATCH  /api/automations/:id                 AutomationEdit 只发变更字段（启停只发 status）
//   DELETE /api/automations/:id                     删除（行内二次确认）
//   POST   /api/automations/:id/run                 {requestId:uuid, expectedUpdatedAt} 立即运行；requestId 成功前稳定复用
//   AutomationEdit 严格白名单：{name?,prompt?,status?:"ACTIVE"|"PAUSED",threadId?,model?,effort?,schedule?}。
//   复杂/不可解析的既有调度（原生 cron 表达式等）编辑时不发 schedule，原调度保持不变；
//   zcode:/deepseek: 原生任务不发 threadId（不可改绑）、deepseek 不发 status（无暂停接口）、
//   model/effort 仅 zcode 且 effort 必须与 model 同发。
// 执行引擎仍是本地控制台的 WorkflowStudio SQLite 状态机与网关 HarnessAutomations，本插件不重写它们；
// 详情头部「查看协作台」派发 cmc-huddle:open {groupId:'workflow:'+runId,runId,workflowId}
// 让 @cmc/huddle 定位同一运行组。
// 会话跳转沿用 @cmc/activity 的 cmc:open-session 事件，节点带
// threadId 时才显示「打开会话」。桌面端经 preload 的 dshChat.api 走 main
// 进程白名单（token 不进 renderer），浏览器构建走同源 fetch + cmc.token。
// desktop/main.js 放行（另一人负责）须覆盖：GET /api/automations、/api/automations?harness=zcode、
// /api/automations/targets（limit/q/harness 固定形状）；POST /api/automations、
// PATCH|DELETE /api/automations/<id>（id 可含 %3A）、POST /api/automations/<id>/run，写体严格验参。
// 右侧页签打开统一走窗口事件 cmc-workflow-studio:open-right（{tab?}）：
// 页脚触发与 apply 的 cmc:open-panel 中继都翻译成宿主 sidebarRight.openTab(kind)，本插件不直连宿主导航。
import {
  hostBus, preservedState,
  AUTOMATION_TAB_ID, AUTOMATION_TAB_KIND, AUTOMATION_TAB_TITLE, AUTOMATION_OPEN_RIGHT_EVENT,
  AUTOMATION_PANEL_CSS, styles, RUNS_CONCURRENCY,
  WfRefreshIcon, statusDotColor, statusIndicator, statusLabel, errorText, mapWithConcurrency,
  studioApi, automationApi, gatewayApi,
  automationTabDefinition, openAutomationRightTab, openAutomationRightPanel,
  rememberAutomationOpenDetail, consumePreservedOpenTarget, preservedAutomationTab,
  normalizeWorkflowOpenDetail, tabForOpenDetail,
} from './shared';
import {
  normalizeWorkflows, normalizeRuns, normalizeRunDetail,
  parseApprovalQuestions, canRetryNode, activeNodes,
  openHuddleForRun, ApprovalCard, startBodyFor, newStartRequestId,
} from './workflow';
import {
  DAG_ACTIVE_RUN, DAG_COMMAND_TYPES,
  normalizeDagCatalog, normalizeDagRuns, normalizeDagDetail, normalizeDagRun,
  validateDagDraft, buildDagStartBody, createDagDraft, createDagNode,
  dagPathsFromText, draftFromDagRun, dagTypesForParent,
  openHuddleForDagRun, openHuddleForDagBatch, dagBatchGroupId, newDagRequestId,
  DagComposer, dagNodeDetail,
} from './dag';
import {
  AutomationComposer, AutomationList,
  normalizeAutomations, normalizeAutomationSourceErrors, normalizeAutomationModels, normalizeAutomationTargets,
  normalizeAutomationSchedule, parseAutomationRrule, scheduleFromFields, scheduleFieldsOf, scheduleTextFor,
  automationDraftFromTask, validateAutomationDraft, buildAutomationSaveBody,
  filterAutomations, automationStatusLabel, newUuid, runNowBodyFor,
} from './automation';
import {
  WorkflowStudioPanel, AutomationRightBody, AutomationRightTabTitle, WorkflowStudioTrigger,
} from './panel';

function apply(ctx) {
	try {
		ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
			name: "sidebar.footer.action",
			id: "cmc-workflow-studio",
			order: 50,
			inject: () => ({}),
		}, WorkflowStudioTrigger));
	} catch (error) {
		console.error("[cmc-workflow-studio] 注册页脚入口失败：", error);
	}
	// 原生右侧面板：向宿主右栏注册页签类型（kind cmcAutomation 单例），正文/标题
	// 走 sidebar.right.pane.tab 键控插槽，打开/聚焦/关闭全是宿主 Dock 原生行为。
	try {
		const registerTabType = () => ctx.sidebarRightTabs?.register(automationTabDefinition());
		if (typeof ctx.effect === "function") ctx.effect(registerTabType, "workflow-studio: right tab type");
		else registerTabType();
	} catch (error) {
		console.error("[cmc-workflow-studio] 右侧页签类型注册失败：", error);
	}
	try {
		ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
			name: "sidebar.right.pane.tab",
			key: AUTOMATION_TAB_ID,
		}, AutomationRightBody));
	} catch (error) {
		console.error("[cmc-workflow-studio] 右侧面板正文注册失败：", error);
	}
	try {
		ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
			name: "sidebar.right.pane.tab.title",
			key: AUTOMATION_TAB_ID,
		}, AutomationRightTabTitle));
	} catch (error) {
		console.error("[cmc-workflow-studio] 右侧面板标题注册失败：", error);
	}
	try {
		if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
			const onOpenRight = (event) => {
				const targetTab = event.detail?.tab;
				if (targetTab === "automations") {
					preservedState.tab = "automations";
					preservedState.openTarget = null;
				} else if (targetTab === "workflows") {
					preservedState.tab = "workflows";
				}
				openAutomationRightTab(ctx);
			};
			const onOpenPanel = (event) => {
				const raw = event.detail;
				if (!raw || raw.kind !== "workflows") return;
				// 注册阶段统一入口：正文尚未挂载时先预置页签/深链目标，再打开原生页签；冷挂载首帧消费。
				rememberAutomationOpenDetail(raw);
				openAutomationRightPanel();
			};
			const relay = () => {
				window.addEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
				const offPanel = hostBus().onPanel(['workflows'], onOpenPanel);
				return () => {
					window.removeEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
					offPanel();
				};
			};
			if (typeof ctx.effect === "function") ctx.effect(relay, "workflow-studio: open relay");
			else relay();
		}
	} catch (error) {
		console.error("[cmc-workflow-studio] 右侧面板入口注册失败：", error);
	}
}

export { apply };
export const inject = ["slots", "sidebarRight", "sidebarRightTabs"];
// 供无头 mock 验证读取（查询/归一/组件），正常运行时不使用。
export const __cmcWorkflowStudio = {
	studioApi, normalizeWorkflows, normalizeRuns, normalizeRunDetail,
	parseApprovalQuestions, canRetryNode, activeNodes, statusLabel,
	normalizeWorkflowOpenDetail, openHuddleForRun,
	errorText, WorkflowStudioPanel, ApprovalCard, DagComposer, dagNodeDetail,
	mapWithConcurrency, startBodyFor, newStartRequestId, RUNS_CONCURRENCY,
	normalizeDagCatalog, normalizeDagRuns, normalizeDagDetail, normalizeDagRun,
	validateDagDraft, buildDagStartBody, createDagDraft, createDagNode, dagPathsFromText, draftFromDagRun, DAG_ACTIVE_RUN, dagTypesForParent, DAG_COMMAND_TYPES,
	openHuddleForDagRun, openHuddleForDagBatch, dagBatchGroupId, newDagRequestId,
	automationApi, gatewayApi, AutomationComposer, AutomationList,
	WorkflowStudioTrigger, AutomationRightBody, AutomationRightTabTitle,
	automationTabDefinition, openAutomationRightTab, openAutomationRightPanel,
	AUTOMATION_PANEL_CSS, styles,
	statusDotColor, statusIndicator, WfRefreshIcon,
	rememberAutomationOpenDetail, consumePreservedOpenTarget, preservedAutomationTab,
	AUTOMATION_TAB_ID, AUTOMATION_TAB_KIND, AUTOMATION_TAB_TITLE, AUTOMATION_OPEN_RIGHT_EVENT,
	normalizeAutomations, normalizeAutomationSourceErrors, normalizeAutomationModels, normalizeAutomationTargets,
	normalizeAutomationSchedule, parseAutomationRrule, scheduleFromFields, scheduleFieldsOf, scheduleTextFor,
	automationDraftFromTask, validateAutomationDraft, buildAutomationSaveBody,
	filterAutomations, automationStatusLabel, newUuid, runNowBodyFor, tabForOpenDetail,
};
