// @cmc/workflow-studio — ZCode 运行视图（DSH 右栏工作流详情内嵌）。
//
// 直接复用本地控制台已接入的 ZCode 原版组件（components/local-console/ui/
// vendor/zcode-workflow，Apache-2.0），不另起挂载根：本文件就是宿主
// React 树里的普通组件，JSX 与原版组件同树渲染。数据适配两种来源：
// - 普通工作流（dag 省略/false）：run 是 lib/client.js 的 normalizeRunDetail
//   产物，节点补传 parallelGroup/hidden/visible/instruction 后，直接走共享的
//   ui/workflow-zcode/graph-adapter.js（buildLocalGraph/buildLocalRun），与
//   本地控制台 mount.tsx 同一条路径。波次 = 相邻同 parallelGroup 一批。
// - 编排 DAG（dag=true）：run 是 normalizeDagRun 产物（节点 id/label/text +
//   dependsOn），按真实 dependsOn/after 做拓扑分层（Kahn 逐层：依赖全部已
//   落层才进入下一波），阶段边只在某条真实依赖跨波时才出现，不虚构连线；
//   成环的剩余节点收进最后一波且波内不连边。状态按 DAG 词汇
//   （succeeded/blocked/skipped/cancelled…）映射到原版四值状态。
//
// 点击契约（与 mount.tsx 同口径）：时间线药丸 / 阶段列表药丸 → onSelect(nodeId)
// （nodeId 走药丸 slot/instance 的 siteId，即适配层里 lane = nodeId）；
// 时间线站头点选单点站同样 onSelect 该节点，多点站只落点定位；「还有 n 个」
// （onOpenMore）与站头落点都只定位到对应阶段（landing），不替用户选节点。
// 时间线、阶段列表共用 buildWorkflowTimeline 的同一个模型对象。
//
// 样式：原版 workflow-zcode.css（.wf-*）由宿主统一引入；本文件只带
// .cmc-zcode-run 作用域内的宿主变量映射、Tailwind 最小回退
// （DSH 宿主不提供工具类，与本地控制台 workflow-studio.css 同一回退集）与窄栏适配。
import * as React from 'react';
import { WorkflowTimeline } from '../../../../../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimeline.tsx';
import { WorkflowRunPhaseList } from '../../../../../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunPhaseList.tsx';
import { buildWorkflowTimeline } from '../../../../../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-model.ts';
import { ZcodeIntlProvider } from '../../../../../../components/local-console/ui/workflow-zcode/intl.tsx';
import { buildLocalGraph, buildLocalRun } from '../../../../../../components/local-console/ui/workflow-zcode/graph-adapter.js';

/** normalizeRunDetail / normalizeDagRun 的节点超集（字段全可选，两种形态共用一个入口类型）。 */
export interface ZcodeRunNode {
	nodeId?: string;
	id?: string;
	title?: string;
	label?: string;
	instruction?: string;
	text?: string;
	summary?: string;
	model?: string;
	status?: string;
	threadId?: string;
	parallelGroup?: string;
	hidden?: boolean;
	visible?: boolean;
	dependsOn?: string[];
	after?: string[] | string;
	type?: string;
	[key: string]: unknown;
}

export interface ZcodeRunData {
	id?: string;
	status?: string;
	nodes?: ZcodeRunNode[];
	messages?: Array<{ id?: string; from?: string; to?: string; [key: string]: unknown }>;
	[key: string]: unknown;
}

export interface ZcodeRunProps {
	run: ZcodeRunData;
	dag?: boolean;
	onSelect: (nodeId: string) => void;
}

/** 适配层内部的统一节点视图：两种来源先归一到这里，再各自建图。 */
interface ViewNode {
	nodeId: string;
	title: string;
	instruction: string;
	model: string;
	status: string;
	threadId: string;
	parallelGroup: string;
	hidden?: boolean;
	visible?: boolean;
	dependsOn: string[];
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** 真实依赖：dependsOn 与 after（数组或单串）合并去重，坏形状丢弃；自依赖在这里剔除。 */
function depsOf(node: ZcodeRunNode, selfId: string): string[] {
	const raw: string[] = [];
	if (Array.isArray(node.dependsOn)) raw.push(...node.dependsOn.filter((d): d is string => typeof d === 'string'));
	if (Array.isArray(node.after)) raw.push(...node.after.filter((d): d is string => typeof d === 'string'));
	else if (typeof node.after === 'string' && node.after) raw.push(node.after);
	return [...new Set(raw)].filter((d) => d && d !== selfId);
}

function toViewNodes(run: ZcodeRunData, dagMode: boolean): ViewNode[] {
	return (Array.isArray(run.nodes) ? run.nodes : [])
		.filter((node) => node && typeof node === 'object')
		.map((node) => {
			const nodeId = dagMode ? str(node.id) || str(node.nodeId) : str(node.nodeId) || str(node.id);
			return {
				nodeId,
				title: dagMode
					? str(node.label) || str(node.title)
					: str(node.title) || str(node.label),
				instruction: str(node.instruction) || str(node.text) || str(node.summary),
				model: str(node.model),
				status: str(node.status),
				threadId: str(node.threadId),
				parallelGroup: str(node.parallelGroup),
				...(node.hidden === true ? { hidden: true } : {}),
				...(node.visible === false ? { visible: false } : {}),
				dependsOn: depsOf(node, nodeId),
			};
		})
		.filter((node) => node.nodeId);
}

/** 与 graph-adapter.visibleNodes 同规则：hidden / visible=false 不进图。 */
function visibleNodes(nodes: ViewNode[]): ViewNode[] {
	return nodes.filter((n) => n.hidden !== true && n.visible !== false);
}

/** 波次命名与 graph-adapter.phaseNameOf 同规则（一站内拼标题、超长截断）。 */
function phaseNameOf(wave: ViewNode[], index: number): string {
	if (wave.length === 1) return wave[0].title || `阶段 ${index + 1}`;
	const titles = wave.map((n) => n.title || n.nodeId).join('、');
	return titles.length > 24 ? titles.slice(0, 23) + '…' : titles;
}

/**
 * DAG 拓扑分层（Kahn 逐层）：一波 = 依赖已全部进入更早波次的节点，层序即最长依赖链。
 * 始终扫不出下一波时只剩成环节点：收进最后一波（原序），不为它们补任何边。
 */
function dagWaves(nodes: ViewNode[]): ViewNode[][] {
	const ids = new Set(nodes.map((n) => n.nodeId));
	const placed = new Set<string>();
	const waves: ViewNode[][] = [];
	let remaining = [...nodes];
	while (remaining.length) {
		const wave = remaining.filter((n) =>
			n.dependsOn.every((dep) => !ids.has(dep) || placed.has(dep)),
		);
		if (!wave.length) {
			waves.push(remaining);
			break;
		}
		waves.push(wave);
		wave.forEach((n) => placed.add(n.nodeId));
		const waveIds = new Set(wave.map((n) => n.nodeId));
		remaining = remaining.filter((n) => !waveIds.has(n.nodeId));
	}
	return waves.filter((wave) => wave.length > 0);
}

type DagGraph = {
	steps: Array<Record<string, unknown>>;
	lanes: Array<Record<string, unknown>>;
	participants: Array<Record<string, unknown>>;
	handoffs: Array<Record<string, unknown>>;
	phases: Array<Record<string, unknown>>;
	phaseEdges: Array<{ from: string; to: string }>;
};

/** 与 buildLocalGraph 同形状的图（steps/lanes/participants 一致），区别只在波次与边的来源。 */
function buildDagGraph(nodes: ViewNode[], waves: ViewNode[][]): DagGraph {
	const phases = waves.map((wave, i) => ({ id: `wave-${i + 1}`, name: phaseNameOf(wave, i) }));
	const phaseOf = new Map<string, string>();
	waves.forEach((wave, i) => wave.forEach((n) => phaseOf.set(n.nodeId, phases[i].id)));
	const lanes = nodes.map((n) => ({ id: n.nodeId, ...(n.title ? { name: n.title } : {}) }));
	const steps = nodes.map((n) => ({
		id: n.nodeId, kind: 'ask', label: n.title || n.nodeId,
		lane: n.nodeId, phase: phaseOf.get(n.nodeId),
	}));
	const participants = nodes.map((n) => ({
		id: `p-${n.nodeId}`, phase: phaseOf.get(n.nodeId), lane: n.nodeId, steps: [n.nodeId],
	}));
	const partOf = new Map(nodes.map((n) => [n.nodeId, `p-${n.nodeId}`]));
	const ids = new Set(nodes.map((n) => n.nodeId));
	const edgeSeen = new Set<string>();
	const phaseEdges: Array<{ from: string; to: string }> = [];
	const handoffs: Array<Record<string, unknown>> = [];
	for (const node of nodes) {
		for (const dep of node.dependsOn) {
			if (!ids.has(dep)) continue;
			handoffs.push({ from: partOf.get(dep), to: partOf.get(node.nodeId) });
			const from = phaseOf.get(dep);
			const to = phaseOf.get(node.nodeId);
			if (!from || !to || from === to) continue;
			const key = `${from}>${to}`;
			if (edgeSeen.has(key)) continue;
			edgeSeen.add(key);
			phaseEdges.push({ from, to });
		}
	}
	return { steps, lanes, participants, handoffs, phases, phaseEdges };
}

/** DAG 节点状态 → 原版 StepRunStatus 四值（与 graph-adapter.stepStatus 同口径，补 DAG 词汇）。 */
function dagStepStatus(status: string): 'running' | 'done' | 'failed' | 'pending' {
	switch (status) {
		case 'running':
		case 'waiting_approval':
		case 'starting':
			return 'running';
		case 'succeeded':
		case 'completed':
		case 'done':
		case 'settled':
			return 'done';
		case 'failed':
		case 'errored':
		case 'error':
		case 'interrupted':
			return 'failed';
		default:
			return 'pending';
	}
}

function dagNodePhase(status: string): { phase: string; outcome?: string } {
	const s = dagStepStatus(status);
	if (s === 'running') return { phase: status === 'waiting_approval' ? 'waiting' : 'executing' };
	if (s === 'done') return { phase: 'settled', outcome: 'ok' };
	if (s === 'failed') return { phase: 'settled', outcome: 'failed' };
	if (status === 'stopped' || status === 'skipped' || status === 'cancelled') {
		return { phase: 'settled', outcome: 'cancelled' };
	}
	// blocked（等依赖/条件）与 queued 一样留在队列里，不结算、不失败。
	return { phase: 'queued' };
}

function dagActorStatus(status: string): string {
	const s = dagStepStatus(status);
	if (s === 'running') return 'running';
	if (s === 'pending') return 'waiting';
	return 'completed';
}

function dagRunStatus(status: string): string {
	if (status === 'running' || status === 'waiting_approval' || status === 'blocked') return 'running';
	if (status === 'succeeded' || status === 'completed' || status === 'done' || status === 'settled') return 'completed';
	if (status === 'failed' || status === 'errored' || status === 'error') return 'errored';
	if (status === 'stopped' || status === 'cancelled') return 'stopped';
	return 'pending';
}

/** 与 buildLocalRun 同形状的运行态，状态映射换 DAG 词汇。 */
function buildDagRun(run: ZcodeRunData, nodes: ViewNode[], waves: ViewNode[][]): Record<string, unknown> {
	const phaseNames = waves.map((wave, i) => phaseNameOf(wave, i));
	const phaseNameOfNode = new Map<string, string>();
	waves.forEach((wave, i) => wave.forEach((n) => phaseNameOfNode.set(n.nodeId, phaseNames[i])));
	const actors = nodes.map((n) => ({
		siteId: n.nodeId, ordinal: 1,
		...(n.title ? { name: n.title } : {}),
		...(n.threadId ? { sessionId: n.threadId } : {}),
		status: dagActorStatus(n.status),
		...(phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {}),
		...(n.model ? { model: n.model } : {}),
	}));
	const runNodes = nodes.map((n) => {
		const { phase, outcome } = dagNodePhase(n.status);
		return {
			siteId: n.nodeId, ordinal: 1, kind: 'ask', phase,
			...(outcome ? { outcome } : {}),
			actorSiteId: n.nodeId, actorOrdinal: 1,
			...(phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {}),
			...(n.instruction ? { instructionsHead: n.instruction.slice(0, 240) } : {}),
		};
	});
	return {
		runId: str(run.id) || 'run',
		status: dagRunStatus(str(run.status)),
		usage: { spentTokens: 0, nodesUsed: nodes.length },
		actors, nodes: runNodes,
		...(phaseNames.length ? { phaseNames } : {}),
	};
}

type LocalAdapterFn = (view: unknown) => Record<string, unknown>;
const localGraph: LocalAdapterFn = buildLocalGraph as unknown as LocalAdapterFn;
const localRun: LocalAdapterFn = buildLocalRun as unknown as LocalAdapterFn;

/** dag 未传时的形态判定：节点带 dependsOn/after，或 label+type 的编排节点形状。 */
function looksDag(nodes: ZcodeRunNode[] | undefined): boolean {
	return (Array.isArray(nodes) ? nodes : []).some((node) =>
		Array.isArray(node?.dependsOn) ||
		node?.after !== undefined ||
		(typeof node?.label === 'string' && typeof node?.type === 'string' && !node?.nodeId),
	);
}

interface PillLike {
	key?: string;
	slot?: { siteId: string };
	instance?: { siteId: string };
}

/** 药丸 → nodeId：优先 slot/instance 的 siteId（适配层 lane 即 nodeId），兜底拆参与者 id 的 `p-` 前缀。 */
function nodeIdOfPill(pill: PillLike): string {
	if (pill.slot?.siteId) return pill.slot.siteId;
	if (pill.instance?.siteId) return pill.instance.siteId;
	const key = str(pill.key);
	if (!key) return '';
	return (key.startsWith('p-') ? key.slice(2) : key).split('@')[0];
}

const ZCODE_RUN_CSS = `
.cmc-zcode-run { display: grid; gap: 12px; min-width: 0; color: var(--dsw-alias-label-primary, inherit); font: inherit; container-type: inline-size; container-name: cmc-zcode-run;
  --color-foreground: var(--dsw-alias-label-primary, #1c2a23);
  --color-foreground-subtle: var(--dsw-alias-label-secondary, #4d6156);
  --color-foreground-subtlest: var(--dsw-alias-label-tertiary, #64776b);
  --color-background: var(--dsw-alias-fill-l1, #ffffff);
  --color-surface: var(--dsw-alias-fill-l1, #ffffff);
  --color-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.10));
  --color-hover: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.10));
  --color-border: var(--dsw-alias-border-l1, #dfe7e2);
  --color-border-hover: var(--dsw-alias-border-l1, #b9c6be);
  --color-warning: var(--dsw-alias-state-warning-primary, #b07d17);
  --color-destructive: var(--dsw-alias-state-error-primary, #9a3b31);
  --color-success: var(--dsw-alias-state-success-primary, #1a7f37);
  --color-ring: var(--dsw-alias-state-info-primary, #275a44);
  --color-workflow-trace: var(--dsw-alias-border-l1, #8a9a90);
}
.cmc-zcode-run, .cmc-zcode-run *, .cmc-zcode-run *::before, .cmc-zcode-run *::after { box-sizing: border-box; }
.cmc-zcode-run .wf-motion button {
  appearance: none; border: 0; margin: 0; padding: 0; background-color: transparent;
  color: inherit; font: inherit; text-align: inherit; cursor: pointer; min-height: 0;
}
.cmc-zcode-run .wf-motion button:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .wf-pill-tail > * { grid-area: 1 / 1; }
.cmc-zcode-run .wf-motion button:focus-visible { outline: 2px solid var(--color-ring); outline-offset: -2px; }
.cmc-zcode-run .wf-scroller { scrollbar-width: none; }
.cmc-zcode-run-timeline { min-width: 0; }
.cmc-zcode-run-phases { display: flex; flex-direction: column; min-height: 0; max-height: min(52vh, 600px); border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); overflow: hidden; }
.cmc-zcode-run-empty { padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: var(--dsw-alias-label-tertiary, inherit); font-size: 13px; line-height: 1.5; min-width: 0; }
.cmc-zcode-run :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: -2px; }
@container cmc-zcode-run (max-width: 480px) {
  .cmc-zcode-run { gap: 10px; }
  .cmc-zcode-run-phases { max-height: 44vh; }
}
@media (forced-colors: active) {
  .cmc-zcode-run :focus-visible { outline-color: Highlight; }
  .cmc-zcode-run-phases, .cmc-zcode-run-empty { border-color: CanvasText; }
}
/* Tailwind 最小回退（仅 .cmc-zcode-run .wf-motion 内，与本地控制台 workflow-studio.css 同集）：
   DSH 宿主不提供工具类；只覆盖原版组件用到的布局/溢出/定位与颜色类，颜色走上方 --color-* 映射。 */
.cmc-zcode-run .wf-motion.relative, .cmc-zcode-run .wf-motion .relative { position: relative; }
.cmc-zcode-run .wf-motion.absolute, .cmc-zcode-run .wf-motion .absolute { position: absolute; }
.cmc-zcode-run .wf-motion .inset-x-0 { left: 0; right: 0; }
.cmc-zcode-run .wf-motion .inset-y-0 { top: 0; bottom: 0; }
.cmc-zcode-run .wf-motion .left-0 { left: 0; } .cmc-zcode-run .wf-motion .right-0 { right: 0; }
.cmc-zcode-run .wf-motion .top-0 { top: 0; } .cmc-zcode-run .wf-motion .bottom-0 { bottom: 0; }
.cmc-zcode-run .wf-motion .left-4 { left: 16px; } .cmc-zcode-run .wf-motion .top-6 { top: 24px; }
.cmc-zcode-run .wf-motion .left-\\[14px\\] { left: 14px; } .cmc-zcode-run .wf-motion .top-\\[5px\\] { top: 5px; }
.cmc-zcode-run .wf-motion .top-\\[13px\\] { top: 13px; }
.cmc-zcode-run .wf-motion .left-\\[20\\.25px\\] { left: 20.25px; } .cmc-zcode-run .wf-motion .left-\\[20\\.5px\\] { left: 20.5px; }
.cmc-zcode-run .wf-motion.flex, .cmc-zcode-run .wf-motion .flex { display: flex; }
.cmc-zcode-run .wf-motion .inline-flex { display: inline-flex; }
.cmc-zcode-run .wf-motion .grid { display: grid; } .cmc-zcode-run .wf-motion .inline-block { display: inline-block; }
.cmc-zcode-run .wf-motion .contents { display: contents; } .cmc-zcode-run .wf-motion .block { display: block; }
.cmc-zcode-run .wf-motion.flex-1, .cmc-zcode-run .wf-motion .flex-1 { flex: 1 1 0%; }
.cmc-zcode-run .wf-motion.flex-col, .cmc-zcode-run .wf-motion .flex-col { flex-direction: column; }
.cmc-zcode-run .wf-motion .shrink-0 { flex-shrink: 0; } .cmc-zcode-run .wf-motion .shrink { flex-shrink: 1; }
.cmc-zcode-run .wf-motion .basis-0 { flex-basis: 0; }
.cmc-zcode-run .wf-motion .items-center { align-items: center; } .cmc-zcode-run .wf-motion .items-baseline { align-items: baseline; }
.cmc-zcode-run .wf-motion .items-start { align-items: flex-start; }
.cmc-zcode-run .wf-motion .justify-center { justify-content: center; } .cmc-zcode-run .wf-motion .place-items-center { place-items: center; }
.cmc-zcode-run .wf-motion .gap-px, .cmc-zcode-run .wf-motion .gap-x-2 { column-gap: 8px; }
.cmc-zcode-run .wf-motion .gap-1 { gap: 4px; } .cmc-zcode-run .wf-motion .gap-1\\.5 { gap: 6px; }
.cmc-zcode-run .wf-motion .gap-2 { gap: 8px; } .cmc-zcode-run .wf-motion .gap-2\\.5 { gap: 10px; } .cmc-zcode-run .wf-motion .gap-3 { gap: 12px; }
.cmc-zcode-run .wf-motion .gap-\\[3px\\] { gap: 3px; } .cmc-zcode-run .wf-motion .gap-\\[5px\\] { gap: 5px; } .cmc-zcode-run .wf-motion .gap-px { gap: 1px; }
.cmc-zcode-run .wf-motion .grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cmc-zcode-run .wf-motion .col-span-2 { grid-column: span 2 / span 2; }
.cmc-zcode-run .wf-motion.overflow-auto, .cmc-zcode-run .wf-motion .overflow-auto { overflow: auto; }
.cmc-zcode-run .wf-motion .overflow-hidden { overflow: hidden; }
.cmc-zcode-run .wf-motion .overflow-visible { overflow: visible; }
.cmc-zcode-run .wf-motion .overflow-x-auto { overflow-x: auto; } .cmc-zcode-run .wf-motion .overflow-y-hidden { overflow-y: hidden; }
.cmc-zcode-run .wf-motion.min-w-0, .cmc-zcode-run .wf-motion .min-w-0 { min-width: 0; }
.cmc-zcode-run .wf-motion.min-h-0, .cmc-zcode-run .wf-motion .min-h-0 { min-height: 0; }
.cmc-zcode-run .wf-motion .min-w-3 { min-width: 12px; } .cmc-zcode-run .wf-motion .min-w-0\\.5 { min-width: 2px; }
.cmc-zcode-run .wf-motion .min-w-\\[42px\\] { min-width: 42px; } .cmc-zcode-run .wf-motion .max-w-\\[300px\\] { max-width: 300px; }
.cmc-zcode-run .wf-motion .max-w-\\[45\\%\\] { max-width: 45%; }
.cmc-zcode-run .wf-motion .w-full { width: 100%; } .cmc-zcode-run .wf-motion .w-11 { width: 44px; }
.cmc-zcode-run .wf-motion .w-px { width: 1px; } .cmc-zcode-run .wf-motion .w-\\[1\\.5px\\] { width: 1.5px; }
.cmc-zcode-run .wf-motion .h-0 { height: 0; } .cmc-zcode-run .wf-motion .h-px { height: 1px; } .cmc-zcode-run .wf-motion .h-0\\.5 { height: 2px; }
.cmc-zcode-run .wf-motion .h-3 { height: 12px; } .cmc-zcode-run .wf-motion .h-3\\.5 { height: 14px; } .cmc-zcode-run .wf-motion .h-4 { height: 16px; }
.cmc-zcode-run .wf-motion .h-6 { height: 24px; } .cmc-zcode-run .wf-motion .h-8 { height: 32px; } .cmc-zcode-run .wf-motion .h-9 { height: 36px; }
.cmc-zcode-run .wf-motion .h-\\[3px\\] { height: 3px; } .cmc-zcode-run .wf-motion .h-\\[22px\\] { height: 22px; } .cmc-zcode-run .wf-motion .h-full { height: 100%; }
.cmc-zcode-run .wf-motion .size-2 { width: 8px; height: 8px; } .cmc-zcode-run .wf-motion .size-2\\.5 { width: 10px; height: 10px; }
.cmc-zcode-run .wf-motion .size-3 { width: 12px; height: 12px; } .cmc-zcode-run .wf-motion .size-3\\.5 { width: 14px; height: 14px; }
.cmc-zcode-run .wf-motion .size-4 { width: 16px; height: 16px; }
.cmc-zcode-run .wf-motion .size-px { width: 1px; height: 1px; } .cmc-zcode-run .wf-motion .size-\\[11px\\] { width: 11px; height: 11px; }
.cmc-zcode-run .wf-motion .p-1, .cmc-zcode-run .wf-motion .px-1 { padding-left: 4px; padding-right: 4px; }
.cmc-zcode-run .wf-motion .px-2 { padding-left: 8px; padding-right: 8px; }
.cmc-zcode-run .wf-motion .pl-1 { padding-left: 4px; } .cmc-zcode-run .wf-motion .pl-1\\.5 { padding-left: 6px; } .cmc-zcode-run .wf-motion .pl-2 { padding-left: 8px; }
.cmc-zcode-run .wf-motion .pl-\\[39px\\] { padding-left: 39px; }
.cmc-zcode-run .wf-motion .pr-1\\.5 { padding-right: 6px; } .cmc-zcode-run .wf-motion .pr-2 { padding-right: 8px; }
.cmc-zcode-run .wf-motion .pr-2\\.5 { padding-right: 10px; } .cmc-zcode-run .wf-motion .pr-3 { padding-right: 12px; }
.cmc-zcode-run .wf-motion .pt-0\\.5 { padding-top: 2px; } .cmc-zcode-run .wf-motion .pt-2 { padding-top: 8px; } .cmc-zcode-run .wf-motion .pt-2\\.5 { padding-top: 10px; }
.cmc-zcode-run .wf-motion .py-1 { padding-top: 4px; padding-bottom: 4px; } .cmc-zcode-run .wf-motion .py-1\\.5 { padding-top: 6px; padding-bottom: 6px; }
.cmc-zcode-run .wf-motion .pb-3 { padding-bottom: 12px; }
.cmc-zcode-run .wf-motion .ml-1 { margin-left: 4px; } .cmc-zcode-run .wf-motion .ml-px { margin-left: 1px; }
.cmc-zcode-run .wf-motion .ml-\\[3px\\] { margin-left: 3px; } .cmc-zcode-run .wf-motion .ml-\\[26px\\] { margin-left: 26px; }
.cmc-zcode-run .wf-motion .mr-0\\.5 { margin-right: 2px; } .cmc-zcode-run .wf-motion .mr-2 { margin-right: 8px; }
.cmc-zcode-run .wf-motion .mt-0\\.5 { margin-top: 2px; } .cmc-zcode-run .wf-motion .mt-1 { margin-top: 4px; }
.cmc-zcode-run .wf-motion .first\\:mt-0:first-child { margin-top: 0; }
.cmc-zcode-run .wf-motion .mx-3 { margin-left: 12px; margin-right: 12px; }
.cmc-zcode-run .wf-motion .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmc-zcode-run .wf-motion .whitespace-nowrap { white-space: nowrap; }
.cmc-zcode-run .wf-motion .whitespace-pre-wrap { white-space: pre-wrap; } .cmc-zcode-run .wf-motion .break-words { overflow-wrap: break-word; }
.cmc-zcode-run .wf-motion .text-left { text-align: left; } .cmc-zcode-run .wf-motion .text-center { text-align: center; }
.cmc-zcode-run .wf-motion .align-\\[-1px\\] { vertical-align: -1px; }
.cmc-zcode-run .wf-motion .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.cmc-zcode-run .wf-motion .cursor-pointer { cursor: pointer; } .cmc-zcode-run .wf-motion .outline-none { outline: none; }
.cmc-zcode-run .wf-motion .pointer-events-none { pointer-events: none; } .cmc-zcode-run .wf-motion .pointer-events-auto { pointer-events: auto; }
.cmc-zcode-run .wf-motion .rounded-full { border-radius: 999px; } .cmc-zcode-run .wf-motion .rounded-lg { border-radius: 8px; }
.cmc-zcode-run .wf-motion .rounded-md { border-radius: 8px; }
.cmc-zcode-run .wf-motion .rounded-sm { border-radius: 6px; } .cmc-zcode-run .wf-motion .rounded-xs { border-radius: 4px; }
.cmc-zcode-run .wf-motion .border-t { border-top: 1px solid var(--color-border, #dfe7e2); }
.cmc-zcode-run .wf-motion .border-dashed { border-style: dashed; } .cmc-zcode-run .wf-motion .border-\\[1\\.5px\\] { border-width: 1.5px; }
.cmc-zcode-run .wf-motion .border-solid { border-style: solid; }
.cmc-zcode-run .wf-motion .border-current { border-color: currentColor; }
.cmc-zcode-run .wf-motion .border-warning { border-color: var(--color-warning); }
.cmc-zcode-run .wf-motion .border-foreground-subtlest { border-color: var(--color-foreground-subtlest); }
.cmc-zcode-run .wf-motion .text-ui-base { font-size: 14px; } .cmc-zcode-run .wf-motion .text-ui-sm { font-size: 12px; }
.cmc-zcode-run .wf-motion .text-ui-xs { font-size: 10px; } .cmc-zcode-run .wf-motion .text-ui-2xs { font-size: 9px; } .cmc-zcode-run .wf-motion .text-ui-caption { font-size: 13px; }
.cmc-zcode-run .wf-motion .font-medium { font-weight: 600; } .cmc-zcode-run .wf-motion .font-mono { font-family: ui-monospace, Consolas, monospace; }
.cmc-zcode-run .wf-motion .leading-none { line-height: 1; } .cmc-zcode-run .wf-motion .tabular-nums { font-variant-numeric: tabular-nums; }
.cmc-zcode-run .wf-motion .text-foreground { color: var(--color-foreground, #1c2a23); }
.cmc-zcode-run .wf-motion .text-foreground-subtle { color: var(--color-foreground-subtle, #4d6156); }
.cmc-zcode-run .wf-motion .text-foreground-subtlest { color: var(--color-foreground-subtlest, #64776b); }
.cmc-zcode-run .wf-motion .text-destructive { color: var(--color-destructive, #9a3b31); }
.cmc-zcode-run .wf-motion .text-warning { color: var(--color-warning, #b07d17); }
.cmc-zcode-run .wf-motion .text-success { color: var(--color-success); }
.cmc-zcode-run .wf-motion .bg-surface { background: var(--color-surface, #fff); }
.cmc-zcode-run .wf-motion .bg-background { background: var(--color-background, #fff); }
.cmc-zcode-run .wf-motion .bg-transparent { background: transparent; }
.cmc-zcode-run .wf-motion .bg-success { background: var(--color-success); }
.cmc-zcode-run .wf-motion .bg-warning { background: var(--color-warning); }
.cmc-zcode-run .wf-motion .bg-destructive { background: var(--color-destructive); }
.cmc-zcode-run .wf-motion .bg-foreground { background: var(--color-foreground); }
.cmc-zcode-run .wf-motion .bg-foreground-subtlest { background: var(--color-foreground-subtlest); }
.cmc-zcode-run .wf-motion .bg-border { background: var(--color-border); }
.cmc-zcode-run .wf-motion .bg-tag { background: color-mix(in oklab, var(--color-foreground) 8%, transparent); }
.cmc-zcode-run .wf-motion .opacity-70 { opacity: .7; } .cmc-zcode-run .wf-motion .opacity-80 { opacity: .8; }
.cmc-zcode-run .wf-motion .rotate-90 { transform: rotate(90deg); } .cmc-zcode-run .wf-motion .rotate-180 { transform: rotate(180deg); }
.cmc-zcode-run .wf-motion .transition-colors { transition: color var(--wf-t-base, 160ms) var(--wf-ease, ease), background-color var(--wf-t-base, 160ms) var(--wf-ease, ease), border-color var(--wf-t-base, 160ms) var(--wf-ease, ease); }
.cmc-zcode-run .wf-motion .transition-transform { transition: transform var(--wf-t-fast, 120ms) var(--wf-ease, ease); }
.cmc-zcode-run .wf-motion .hover\\:bg-surface:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .hover\\:bg-surface-hover:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .hover\\:text-foreground:hover { color: var(--color-foreground); }
.cmc-zcode-run .wf-motion .focus-visible\\:ring-2:focus-visible, .cmc-zcode-run .wf-motion .focus-visible\\:ring-ring\\/40:focus-visible { box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-ring) 40%, transparent); }
.cmc-zcode-run .wf-motion .animate-spin { animation: wf-spin 1s linear infinite; }
@keyframes wf-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .cmc-zcode-run .wf-motion .motion-reduce\\:animate-none { animation: none; }
}
`;

export function ZcodeRun({ run, dag, onSelect }: ZcodeRunProps) {
	const runId = str(run?.id);
	const isDag = dag !== undefined ? dag === true : looksDag(run?.nodes);
	const built = React.useMemo(() => {
		const viewNodes = toViewNodes(run ?? {}, isDag);
		const nodes = visibleNodes(viewNodes);
		let graph: Record<string, unknown>;
		let runState: Record<string, unknown>;
		if (isDag) {
			const waves = dagWaves(nodes);
			graph = buildDagGraph(nodes, waves) as unknown as Record<string, unknown>;
			runState = buildDagRun(run ?? {}, nodes, waves);
		} else {
			const view = {
				id: runId || 'run',
				status: str(run?.status),
				nodes: viewNodes,
				messages: Array.isArray(run?.messages) ? run.messages : [],
			};
			graph = localGraph(view);
			runState = localRun(view);
		}
		const model = buildWorkflowTimeline(graph as never, runState as never);
		return { graph, runState, model };
	}, [run, runId, isDag]);

	const [landing, setLanding] = React.useState<{ phaseId: string; key: string } | undefined>(undefined);
	// 换一条 run 时清掉上一条的落点（phase id 是新建的 wave-N，跨 run 无意义）。
	React.useEffect(() => {
		setLanding(undefined);
	}, [runId]);

	const landOnPhase = React.useCallback((phaseId: string) => {
		if (phaseId) setLanding({ phaseId, key: `${phaseId}@${Date.now()}` });
	}, []);

	const handleOpenPill = React.useCallback((pill: PillLike) => {
		const nodeId = nodeIdOfPill(pill);
		if (nodeId) onSelect(nodeId);
	}, [onSelect]);

	const handleOpenActor = React.useCallback((instance: { siteId?: string }) => {
		if (instance?.siteId) onSelect(instance.siteId);
	}, [onSelect]);

	const stations = built.model.stations;
	return (
		<div className="cmc-zcode-run">
			<style>{ZCODE_RUN_CSS}</style>
			{stations.length === 0 ? (
				<div className="cmc-zcode-run-empty">暂无节点</div>
			) : (
				<ZcodeIntlProvider>
					<div className="cmc-zcode-run-timeline">
						<WorkflowTimeline
							model={built.model}
							onOpenPill={handleOpenPill}
							onOpenMore={(station) => landOnPhase(station.id)}
							onSelectStation={(station) => {
								landOnPhase(station.id);
								const pills = station.pills as PillLike[] | undefined;
								if (pills && pills.length === 1) {
									const nodeId = nodeIdOfPill(pills[0]);
									if (nodeId) onSelect(nodeId);
								}
							}}
						/>
					</div>
					<div className="cmc-zcode-run-phases">
						<WorkflowRunPhaseList
							graph={built.graph as never}
							model={built.model}
							run={built.runState as never}
							pendingQuestions={[]}
							{...(landing ? { landing } : {})}
							onOpenActor={handleOpenActor}
							onOpenWorkspace={(phaseId: string) => landOnPhase(phaseId)}
						/>
					</div>
				</ZcodeIntlProvider>
			)}
		</div>
	);
}
