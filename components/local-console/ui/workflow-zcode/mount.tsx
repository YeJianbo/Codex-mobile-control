// React 挂载桥：将 vendor 原版组件接到本地运行数据。
// 只做挂载与更新，不改 vendor 源码；Intl 由本地最小子集提供。
import {createElement} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {WorkflowTimeline} from '../vendor/zcode-workflow/components/workflow-timeline/WorkflowTimeline.js';
import {WorkflowRunPhaseList} from '../vendor/zcode-workflow/app-shell/WorkflowRunPhaseList.js';
import {buildWorkflowTimeline} from '../vendor/zcode-workflow/components/workflow-timeline/timeline-model.js';
import {ZcodeIntlProvider} from './intl.js';
import {buildLocalGraph, buildLocalRun} from './graph-adapter.js';

type LocalRunView = {
  id?: string;
  status?: string;
  nodes?: Array<{
    nodeId: string; title?: string; instruction?: string; model?: string;
    status?: string; threadId?: string; parallelGroup?: string;
    hidden?: boolean; visible?: boolean;
  }>;
  messages?: Array<{id: string; from: string; to: string}>;
};

function toTimeline(view: LocalRunView) {
  const graph = buildLocalGraph(view);
  const run = buildLocalRun(view);
  const model = buildWorkflowTimeline(graph as never, run as never);
  return {graph, run, model};
}

export interface ZcodeActorRef {
  siteId: string;
  ordinal: number;
  sessionId?: string;
  name?: string;
}

interface TimelineMount {
  update(view: LocalRunView): void;
  destroy(): void;
}

export function mountZcodeTimeline(
  host: HTMLElement,
  options: {
    view: LocalRunView;
    onOpenPill?: (ref: ZcodeActorRef) => void;
    onOpenMore?: (phaseId: string) => void;
  },
): TimelineMount {
  const root: Root = createRoot(host);
  let current = options.view;
  const render = () => {
    const {model} = toTimeline(current);
    root.render(createElement(ZcodeIntlProvider, {}, createElement(WorkflowTimeline, {
      model: model as never,
      ...(options.onOpenPill ? {
        onOpenPill: (pill: {slot?: {siteId: string; ordinal: number}; instance?: {siteId: string; ordinal: number; sessionId?: string}; runtimeName?: string}) => {
          const slot = pill.slot || pill.instance;
          if (!slot) return;
          options.onOpenPill!({
            siteId: slot.siteId, ordinal: slot.ordinal,
            ...((pill.instance as {sessionId?: string} | undefined)?.sessionId ? {sessionId: (pill.instance as {sessionId: string}).sessionId} : {}),
            ...(pill.runtimeName ? {name: pill.runtimeName} : {}),
          });
        },
      } : {}),
      ...(options.onOpenMore ? {
        onOpenMore: (station: {id: string}) => options.onOpenMore!(station.id),
      } : {}),
    })));
  };
  render();
  return {
    update(view: LocalRunView) { current = view; render(); },
    destroy() { root.unmount(); },
  };
}

interface PhaseListMount {
  update(view: LocalRunView, landing?: {phaseId: string; key: string}): void;
  destroy(): void;
}

export function mountZcodePhaseList(
  host: HTMLElement,
  options: {
    view: LocalRunView;
    landing?: {phaseId: string; key: string};
    onOpenActor?: (ref: ZcodeActorRef) => void;
  },
): PhaseListMount {
  const root: Root = createRoot(host);
  let current = options.view;
  let landing = options.landing;
  const render = () => {
    const {graph, run, model} = toTimeline(current);
    root.render(createElement(ZcodeIntlProvider, {}, createElement(WorkflowRunPhaseList, {
      graph: graph as never,
      model: model as never,
      run: run as never,
      pendingQuestions: [],
      ...(landing ? {landing} : {}),
      ...(options.onOpenActor ? {
        onOpenActor: (instance: {siteId: string; ordinal: number; sessionId?: string; name?: string}) => {
          options.onOpenActor!({
            siteId: instance.siteId, ordinal: instance.ordinal,
            ...(instance.sessionId ? {sessionId: instance.sessionId} : {}),
            ...(instance.name ? {name: instance.name} : {}),
          });
        },
      } : {}),
    })));
  };
  render();
  return {
    update(view: LocalRunView, nextLanding?: {phaseId: string; key: string}) {
      current = view;
      if (nextLanding !== undefined) landing = nextLanding;
      render();
    },
    destroy() { root.unmount(); },
  };
}
