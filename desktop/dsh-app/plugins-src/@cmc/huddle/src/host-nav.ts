// @cmc/huddle 宿主右侧页签导航与定向打开状态。
import type { HuddleOpenTarget, HuddleSnapshot, SidebarRightLikeForHuddle } from './types';
import { str } from './shared';

export const HUDDLE_TAB_ID = '@cmc/huddle/right';
export const HUDDLE_TAB_KIND = 'cmcHuddle';
export const HUDDLE_TAB_TITLE = '协作台';
export const HUDDLE_OPEN_EVENT = 'cmc-huddle:open';
export const HUDDLE_OPEN_RIGHT_EVENT = 'cmc-huddle:open-right';
export const HUDDLE_OPEN_FULL_EVENT = 'cmc-huddle:open-full';
export const PENDING_GROUP_WAIT_MS = 15000;

export function workflowRunGroupId(runId: string): string {
  return 'workflow:' + runId;
}

/** cmc-huddle:open 详情归一：无参数/坏形状返回 null（泛打开）；只有 runId 时推导 workflow:<runId>。 */
export function normalizeHuddleOpenDetail(detail: unknown): HuddleOpenTarget | null {
  if (!detail || typeof detail !== 'object') return null;
  const d = detail as Record<string, unknown>;
  const runId = str(d.runId);
  const workflowId = str(d.workflowId);
  let groupId = str(d.groupId);
  if (!groupId && runId) groupId = workflowRunGroupId(runId);
  if (!groupId) return null;
  const out: HuddleOpenTarget = { groupId, runId, workflowId };
  return out;
}

/** 定向目标在快照里的状态：found 精确命中本组 / waiting 还没到（保持未选组）/ missing 已过期。绝不返回别的组。 */
export function resolvePendingGroup(snapshot: HuddleSnapshot | null, target: HuddleOpenTarget, ageMs: number): 'found' | 'waiting' | 'missing' {
  if (snapshot && snapshot.groups.some((g) => g.groupId === target.groupId)) return 'found';
  if (Number.isFinite(ageMs) && ageMs >= PENDING_GROUP_WAIT_MS) return 'missing';
  return 'waiting';
}

export function openHuddlePanel(detail?: unknown): void {
  const target = detail === undefined ? null : normalizeHuddleOpenDetail(detail);
  try {
    window.dispatchEvent(target ? new CustomEvent(HUDDLE_OPEN_EVENT, { detail: target }) : new CustomEvent(HUDDLE_OPEN_EVENT));
  } catch { /* 无 DOM 环境忽略 */ }
}

/** 右栏页签类型定义：只声明 kind/id/title，走宿主原生页签路径（与 @cmc/usage 同形态）。 */
export function huddleTabDefinition(): { id: string; kind: string; priority: string; title: (address: string) => string } {
  return { id: HUDDLE_TAB_ID, kind: HUDDLE_TAB_KIND, priority: 'extension', title: () => HUDDLE_TAB_TITLE };
}

/** 经宿主原生导航开/聚焦右侧协作台页签；无挂载会话时宿主 openTab 抛错，只记录并返回 false。 */
export function openHuddleRightTab(ctx: { sidebarRight?: SidebarRightLikeForHuddle }): boolean {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== 'function') return false;
    ctx.sidebarRight.openTab(HUDDLE_TAB_KIND);
    return true;
  } catch (error) {
    console.error('[cmc-huddle] 打开右侧协作台失败：', error);
    return false;
  }
}

export function openHuddleRightPanel(): void {
  try { window.dispatchEvent(new CustomEvent(HUDDLE_OPEN_RIGHT_EVENT)); } catch { /* 无 DOM 环境忽略 */ }
}

export function openHuddleFullPanel(): void {
  try { window.dispatchEvent(new CustomEvent(HUDDLE_OPEN_FULL_EVENT)); } catch { /* 无 DOM 环境忽略 */ }
}

let rightPanelMountedGetter: (() => string) | undefined;

export function setRightPanelMountedGetter(getter: (() => string) | undefined): void {
  rightPanelMountedGetter = getter;
}

export function currentMountedSessionId(): string {
  try { return str(rightPanelMountedGetter?.()); } catch { return ''; }
}

/** 右侧面板的定向目标（cmc-huddle:open 带确切组/运行时写入）：页签打开时读取钉住作用域。 */
let rightDirectedTarget: HuddleOpenTarget | null = null;

export function setRightDirectedTarget(target: HuddleOpenTarget | null): void {
  rightDirectedTarget = target;
}

export function getRightDirectedTarget(): HuddleOpenTarget | null {
  return rightDirectedTarget;
}
