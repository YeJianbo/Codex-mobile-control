// @cmc/huddle 实时进展 UI：分屏监看尾部（PanelTail）与详情实时进展（DetailLiveProgress）。
import { hostBus } from '../../../../host-bus';
import * as React from 'react';
import type { AgentNode, LiveStep } from './types';
import { huddleApi, REQUEST_TIMEOUT_MS, str, timeTextSec, withTimeout } from './shared';
import { styles } from './styles';
import {
  activityFeedTimeMs,
  agentDoingSourceLabel,
  agentRecentActivities,
  agentServerDoingText,
  agentStatusText,
  extractTaskTitle,
  isGenericActivityLabel,
  isRealSession,
  meaningfulActivityText,
  progressActivityEntry,
  toolActivityEntry,
} from './agent-view-model';
import { liveEventAt, liveStepsFromEvent, mergeLiveSteps, tailEntries, tailEntryForEvent } from './live-progress';

/**
 * 分屏面板的真实会话尾部：打开时只读最后一小段（turns=1 现有事件接口），
 * 之后优先吃 transport 的被动 tap 实时增量（hostBus().sessionTail），
 * 未在单聊打开的边车会话不再走 4s 轮询兜底，而是按当前可见 sessionId
 * 按需订阅网关 EventSource 增量流（最多 4 路分屏，卸载/切组/隐藏即释放）。
 */
const activeTailStreams = new Map<string, { refs: number; es: EventSource | null; listeners: Set<(ev: unknown) => void> }>();
const MAX_ACTIVE_TAIL_STREAMS = 4;

function subscribeOnDemandTail(sessionId: string, onEvent: (ev: unknown) => void): () => void {
  if (typeof EventSource !== 'function') return () => {};
  let entry = activeTailStreams.get(sessionId);
  if (!entry) {
    if (activeTailStreams.size >= MAX_ACTIVE_TAIL_STREAMS) return () => {};
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/threads/${encodeURIComponent(sessionId)}/stream`);
    } catch {
      es = null;
    }
    entry = { refs: 0, es, listeners: new Set() };
    if (es) {
      es.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data) as unknown;
          for (const listener of entry!.listeners) listener(parsed);
        } catch { /* ignore malformed frame */ }
      };
    }
    activeTailStreams.set(sessionId, entry);
  }
  entry.refs += 1;
  entry.listeners.add(onEvent);
  return () => {
    const current = activeTailStreams.get(sessionId);
    if (!current) return;
    current.listeners.delete(onEvent);
    current.refs -= 1;
    if (current.refs <= 0) {
      current.es?.close();
      activeTailStreams.delete(sessionId);
    }
  };
}

export function PanelTail({ sessionId }: { sessionId: string }) {
  const [entries, setEntries] = React.useState<Array<{ id: string; text: string }>>([]);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let cancelled = false;
    let unsubscribeTap: (() => void) | undefined;
    let unsubscribeStream: (() => void) | undefined;
    const merge = (incoming: Array<{ id: string; text: string }>) => {
      if (cancelled || !incoming.length) return;
      setEntries((prev) => {
        const byKey = new Map<string, { id: string; text: string }>();
        for (const en of prev) byKey.set(en.id || en.text, en);
        for (const en of incoming) byKey.set(en.id || en.text, en);
        return [...byKey.values()].slice(-6);
      });
    };
    const load = async () => {
      try {
        const payload = await withTimeout(huddleApi('GET',
          `/api/threads/${encodeURIComponent(sessionId)}/events?turns=1&activityDetails=per-event`),
          REQUEST_TIMEOUT_MS);
        if (cancelled) return;
        merge(tailEntries((payload as { events?: unknown })?.events));
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    const tail = hostBus().sessionTail;
    const subscribe = () => {
      if (!unsubscribeTap && tail && typeof tail.subscribe === 'function') {
        try {
          unsubscribeTap = tail.subscribe(sessionId, (ev) => {
            if (cancelled) return;
            const entry = tailEntryForEvent(ev);
            if (entry) merge([entry]);
            setFailed(false);
          });
          if (typeof tail.snapshot === 'function') {
            merge(tailEntries(tail.snapshot(sessionId)));
          }
        } catch { unsubscribeTap = undefined; }
      }
      if (!unsubscribeStream && !document.hidden) {
        unsubscribeStream = subscribeOnDemandTail(sessionId, (ev) => {
          if (cancelled) return;
          const entry = tailEntryForEvent(ev);
          if (entry) merge([entry]);
          setFailed(false);
        });
      }
    };
    const release = () => {
      unsubscribeTap?.();
      unsubscribeTap = undefined;
      unsubscribeStream?.();
      unsubscribeStream = undefined;
    };
    void load();
    subscribe();
    const onVisibility = () => {
      if (document.hidden) release();
      else { void load(); subscribe(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [sessionId]);
  const lines = Array.isArray(entries) ? entries : [];
  if (failed && !lines.length) return <p style={styles.rowMeta}>会话尾部活动读取失败（网关离线时不可用）。</p>;
  if (!lines.length) return <p style={styles.rowMeta}>暂无尾部活动。</p>;
  return (
    <div>
      {lines.map((line, i) => <p key={line.id || i} style={{ ...styles.rowMeta, display: 'block', margin: '2px 0' }}>{line.text}</p>)}
    </div>
  );
}

/**
 * 详情「当前进展」：复用 transport 被动 tap（hostBus().sessionTail 的 subscribe/snapshot），
 * 选中真实会话时仅一次性读取 /events?turns=1&activityDetails=per-event（无轮询、无间隔拉取）；
 * 当前工作优先服务端 doing；尾部事件经 liveStepsFromEvent 只认公开 commentary、计划与真实工具
 * （tool 失败/取消不标已完成，不再从整条消息正文猜测上报）。turn.started 清空旧轮、
 * turn.completed 把在跑步骤转最近完成；异步历史在飞行中跨轮则整批作废（generation+时间门），防晚返回倒退。
 * 会话切换、卸载与文档隐藏都取消订阅并作废在途请求（cancelled + 仅合并当前 sessionId 的事件）。
 * 无 doing 且无实时步骤时回落快照最近动作（recentActivities 的 progress/工具）。
 */
export function DetailLiveProgress({ agent }: { agent: AgentNode }) {
  const sessionId = isRealSession(agent) ? agent.sessionId : '';
  const [steps, setSteps] = React.useState<LiveStep[]>([]);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    setSteps([]);
    setFailed(false);
    if (!sessionId) return undefined;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    const acc = new Map<string, string>();
    const processed = new Set<string>();
    // 轮次代际与时间门：turn.started 递增代际并清空旧轮、把门槛推到本轮开始时刻；
    // turn.completed 把在跑步骤转最近完成并推门槛。异步历史在飞行期间跨轮时整批作废（防晚返回倒退）。
    let generation = 0;
    let ignoreBefore = 0;
    const atMs = (v: string): number => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
    const mergeRaw = (raw: unknown) => {
      if (cancelled) return;
      const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      if (str(e.threadId) && e.threadId !== sessionId) return;
      const eventKey = str(e.eventId) ? `${str(e.type)}:${str(e.eventId)}` : '';
      if (eventKey) {
        if (processed.has(eventKey)) return;
        processed.add(eventKey);
        if (processed.size > 512) processed.delete(processed.values().next().value!);
      }
      const rawType = str(e.type);
      if (rawType === 'turn.started') {
        generation += 1;
        acc.clear();
        const t = atMs(liveEventAt(e));
        if (t) ignoreBefore = t;
        setSteps([]);
        return;
      }
      if (rawType === 'turn.completed') {
        generation += 1;
        acc.clear();
        const doneAt = liveEventAt(e);
        const t = atMs(doneAt);
        if (t) ignoreBefore = t;
        setSteps((prev) => prev.map((s) => (s.state === 'running' ? { ...s, state: 'done' as LiveStep['state'], at: s.at || doneAt } : s)));
        return;
      }
      const incoming = liveStepsFromEvent(raw, acc)
        .filter((s) => { const t = atMs(s.at); return !ignoreBefore || !t || t >= ignoreBefore; });
      if (incoming.length) setSteps((prev) => mergeLiveSteps(prev, incoming));
    };
    const mergeList = (events: unknown) => {
      if (Array.isArray(events)) for (const ev of events) mergeRaw(ev);
    };
    const applyTapSnapshot = () => {
      const tail = hostBus().sessionTail;
      if (tail && typeof tail.snapshot === 'function') {
        try { mergeList(tail.snapshot(sessionId)); } catch { /* 快照不可用时只靠事件流 */ }
      }
    };
    const subscribeTap = () => {
      if (unsubscribe) return;
      const tail = hostBus().sessionTail;
      if (!tail || typeof tail.subscribe !== 'function') return;
      try {
        unsubscribe = tail.subscribe(sessionId, mergeRaw);
      } catch { unsubscribe = undefined; }
    };
    const releaseTap = () => { unsubscribe?.(); unsubscribe = undefined; };
    // 一次性读最后一轮事件（不轮询）；返回结构兼容数组与 {events|items|messages} 包裹。
    // 在途期间若轮次已切换/完成（generation 变化），整批历史作废不合并——tap 快照只补当前轮，防倒退覆盖。
    const fetchGeneration = generation;
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi('GET',
          `/api/threads/${encodeURIComponent(sessionId)}/events?turns=1&activityDetails=per-event`),
          REQUEST_TIMEOUT_MS);
        if (cancelled) return;
        if (fetchGeneration !== generation) return;
        const list = Array.isArray(payload) ? payload
          : (payload as { events?: unknown; items?: unknown; messages?: unknown })?.events
            ?? (payload as { items?: unknown })?.items
            ?? (payload as { messages?: unknown })?.messages;
        mergeList(list);
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        // 事件只读完成后补一次 tap 快照（累计文本覆盖增量累积，避免重复拼接）。
        if (!cancelled && fetchGeneration === generation) applyTapSnapshot();
      }
    })();
    subscribeTap();
    const onVisibility = () => {
      if (document.hidden) releaseTap();
      else { subscribeTap(); applyTapSnapshot(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      releaseTap();
    };
  }, [sessionId]);

  const list = Array.isArray(steps) ? steps : [];
  // 已完成的工具只进入历史。公开说明与计划按事件时间合并，工具单独显示状态。
  const ended = Boolean(agent.terminalState) || agent.status === 'idle';
  const snapshot = progressActivityEntry(agent);
  const live = list.find(s => s.kind === 'progress' || (s.kind === 'plan' && s.state === 'running'));
  const serverDoing = agentServerDoingText(agent);
  const serverAt = serverDoing ? (agentRecentActivities(agent).find((e) => meaningfulActivityText(e) === serverDoing)?.updatedAt || '') : '';
  const serverCurrent = serverDoing ? { text: serverDoing, at: serverAt, id: 'server-doing', kind: 'progress' } : null;
  const snapshotCurrent = snapshot ? { text: meaningfulActivityText(snapshot), at: snapshot.updatedAt, id: 'snapshot', kind: 'progress' } : null;
  // 服务端 doing 优先；仅当尾部 commentary/计划比快照更新时间更新时才用实时条目顶上。
  const liveNewer = Boolean(live && serverDoing && activityFeedTimeMs(live.at) > activityFeedTimeMs(agent.updatedAt));
  const current = liveNewer ? live : serverCurrent || (snapshot && snapshotCurrent && (!live || activityFeedTimeMs(snapshot.updatedAt) >= activityFeedTimeMs(live.at)) ? snapshotCurrent : live);
  const recent = toolActivityEntry(agent);
  const running = !ended && list.find(s => s.kind === 'tool' && s.state === 'running' && !isGenericActivityLabel(s.text));
  const runningTool = running || (!ended && recent?.status === 'running' ? { text: recent.label, at: recent.updatedAt } : null);
  const doneSteps = list.filter(s => (s.state === 'done' || s.state === 'failed' || s.state === 'cancelled') && s.id !== current?.id && s.text !== current?.text).slice(0, 3);
  const fallbackAction = !current && !runningTool && !doneSteps.length && recent ? meaningfulActivityText(recent) : '';
  const fallbackTime = timeTextSec(recent?.updatedAt || '');
  const currentMeta = current ? [current.id === 'server-doing' ? agentDoingSourceLabel(agent) : current.kind === 'plan' && !ended ? '当前步骤' : '最近上报', timeTextSec(current.at)].filter(Boolean).join(' · ') : '';
  const assignment = !current && !ended ? extractTaskTitle(agent.currentTask).slice(0, 120) : '';
  const heading = current ? (ended ? '最后进展' : '当前工作') : assignment ? '分配任务' : '最近动作';
  return (
    <section aria-label="当前进展" style={{ marginTop: '8px', minWidth: '0' }}>
      <div style={{ ...styles.sectionTitle, margin: '8px 0 2px' }}>{heading}</div>
      {current ? (
        <>
          <p style={{ fontSize: '14px', lineHeight: '20px', fontWeight: 600, margin: '2px 0', overflowWrap: 'anywhere' }}>{current.text}</p>
          {currentMeta ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{currentMeta}</p> : null}
        </>
      ) : assignment ? (
        <p style={{ margin: '2px 0', overflowWrap: 'anywhere' }}>{assignment}</p>
      ) : runningTool || doneSteps.length ? null : fallbackAction ? (
        <>
          <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{fallbackAction}</p>
          <p style={{ ...styles.rowMeta, margin: '2px 0' }}>
            {['最近动作', fallbackTime].filter(Boolean).join(' · ')}{failed ? ' · 实时尾部读取失败' : ''}
          </p>
        </>
      ) : (
        <p style={{ ...styles.rowMeta, margin: '2px 0' }}>
          {[agentStatusText(agent), failed ? '暂无实时进展（会话尾部读取失败）' : '暂无实时进展'].join(' · ')}
        </p>
      )}
      {runningTool && runningTool.text !== current?.text ? (
        <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
          正在执行：{runningTool.text}{timeTextSec(runningTool.at) ? ` · ${timeTextSec(runningTool.at)}` : ''}
        </p>
      ) : null}
      {doneSteps.length ? (
        <div style={{ marginTop: '6px' }}>
          {current || assignment ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>最近动作</p> : null}
          <ul style={{ margin: 0, paddingLeft: '18px' }}>
            {doneSteps.map((s) => (
              <li key={s.id} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
                {s.text} · {s.state === 'failed' ? '已失败' : s.state === 'cancelled' ? '已取消' : '已完成'}{timeTextSec(s.at) ? ` · ${timeTextSec(s.at)}` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
