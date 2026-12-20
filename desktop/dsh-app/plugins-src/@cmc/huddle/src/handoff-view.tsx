// @cmc/huddle 跨 Harness 接续交互区（独立状态、预览、提交、轮询与打开子会话）。
import * as React from 'react';
import type {
  AgentNode,
  HandoffPreviewData,
  HandoffReceipt,
  HandoffTargetOption,
  HuddleSnapshot,
  SourceThreadOption,
} from './types';
import { errorText, huddleApi, newRequestId, REQUEST_TIMEOUT_MS, statusLabel, withTimeout } from './shared';
import { styles } from './styles';
import { agentTaskTitle, isRealSession } from './agent-view-model';
import {
  attemptHandoffQuery,
  attemptHandoffSubmit,
  buildHandoffBody,
  canQueryHandoff,
  fetchHandoffPreview,
  filterHandoffTargets,
  handoffStateLabel,
  isStaleHandoffPreview,
  normalizeModelCatalog,
  normalizeSourceThreads,
  openHandoffChildSession,
  sourceOptionFromAgent,
} from './handoff';

export function HandoffSection({ open, focusedAgent, focusedAgentId, snapshot, desktopConsole, onClosePanel }: {
  open: boolean;
  focusedAgent: AgentNode | null;
  focusedAgentId: string;
  snapshot: HuddleSnapshot | null;
  desktopConsole: boolean;
  onClosePanel: () => void;
}) {
  const [handoffTarget, setHandoffTarget] = React.useState('');
  const [handoffText, setHandoffText] = React.useState('');
  const [handoffPreview, setHandoffPreview] = React.useState<{ target: HandoffTargetOption; content: string } | null>(null);
  const [sourceOptions, setSourceOptions] = React.useState<SourceThreadOption[]>([]);
  const [handoffSourceId, setHandoffSourceId] = React.useState('');
  const [sourceBusy, setSourceBusy] = React.useState(false);
  const [sourceError, setSourceError] = React.useState('');
  const [previewData, setPreviewData] = React.useState<HandoffPreviewData | null>(null);
  const [previewBusy, setPreviewBusy] = React.useState(false);
  const [navBusy, setNavBusy] = React.useState(false);
  const [navError, setNavError] = React.useState('');
  const sourcesAttemptedRef = React.useRef(false);
  const [modelOptions, setModelOptions] = React.useState<HandoffTargetOption[]>([]);
  const [catalogError, setCatalogError] = React.useState('');
  const [catalogBusy, setCatalogBusy] = React.useState(false);
  const [handoffRecord, setHandoffRecord] = React.useState<HandoffReceipt | null>(null);
  const catalogAttemptedRef = React.useRef(false);
  const [handoffResult, setHandoffResult] = React.useState('');
  const [handoffBusy, setHandoffBusy] = React.useState(false);
  const [submittedRequestId, setSubmittedRequestId] = React.useState('');
  const [handoffUnknownLock, setHandoffUnknownLock] = React.useState(false);
  const [handoffConflict, setHandoffConflict] = React.useState(false);
  const previewTokenRef = React.useRef(0);
  const handoffRequestRef = React.useRef('');

  React.useEffect(() => {
    setHandoffPreview(null);
    setHandoffResult('');
    setHandoffRecord(null);
    setPreviewData(null);
    setNavError('');
    setHandoffText(focusedAgent ? agentTaskTitle(focusedAgent) : '');
    if (!handoffUnknownLock && focusedAgent && isRealSession(focusedAgent) && focusedAgent.status === 'idle') setHandoffSourceId(focusedAgent.sessionId);
    handoffRequestRef.current = '';
  }, [focusedAgentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handoffOptions = filterHandoffTargets(modelOptions,
    sourceOptions.find((o) => o.id === handoffSourceId)?.harness
    || snapshot?.agents.find((a) => a.sessionId === handoffSourceId || a.agentId === handoffSourceId)?.harness || '');

  const loadCatalog = React.useCallback(async (force: boolean) => {
    if (catalogBusy) return;
    setCatalogBusy(true);
    setCatalogError('');
    try {
      const payload = await withTimeout(huddleApi('GET', '/api/cross-harness/models'), REQUEST_TIMEOUT_MS);
      setModelOptions((prev) => {
        const next = normalizeModelCatalog(payload, snapshot);
        return next.length ? next : prev;
      });
    } catch (e) {
      setCatalogError(errorText(e));
    } finally {
      setCatalogBusy(false);
    }
    void force;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, catalogBusy]);

  React.useEffect(() => {
    if (!open || catalogAttemptedRef.current) return;
    catalogAttemptedRef.current = true;
    void loadCatalog(false);
  }, [open, loadCatalog]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadSources = async () => {
    if (sourceBusy) return;
    setSourceBusy(true);
    setSourceError('');
    try {
      const payload = await withTimeout(huddleApi('GET', '/api/threads?limit=30&subagents=running'), REQUEST_TIMEOUT_MS);
      const extra = sourceOptionFromAgent(focusedAgent);
      const next = normalizeSourceThreads(payload, extra);
      const enriched = next.map((o) => {
        if (o.harness) return o;
        const a = snapshot?.agents.find((x) => x.sessionId === o.id || x.agentId === o.id);
        return a?.harness ? { ...o, harness: a.harness } : o;
      });
      setSourceOptions(enriched);
      setHandoffSourceId((prev) => (enriched.some((o) => o.id === prev) ? prev : extra?.id || enriched[0]?.id || ''));
    } catch (e) {
      setSourceError(errorText(e));
    } finally {
      setSourceBusy(false);
    }
  };

  React.useEffect(() => {
    if (!open || sourcesAttemptedRef.current) return;
    sourcesAttemptedRef.current = true;
    void loadSources();
  }, [open, focusedAgentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedSource = sourceOptions.find((o) => o.id === handoffSourceId) || null;

  const invalidateHandoffPreview = () => {
    previewTokenRef.current += 1;
    setHandoffPreview(null);
    setPreviewData(null);
    setHandoffResult('');
    setNavError('');
    if (!handoffRecord && !handoffUnknownLock && !handoffConflict) {
      handoffRequestRef.current = '';
      setSubmittedRequestId('');
    }
  };

  const previewHandoff = () => {
    const target = handoffOptions.find((t) => t.model === handoffTarget);
    if (!selectedSource || !target || previewBusy || handoffUnknownLock) return;
    if (!desktopConsole) {
      setHandoffResult('接续预览仅允许本机调用：请在桌面端读取预览（浏览器请求会被服务端本地限制拒绝）。');
      return;
    }
    const token = ++previewTokenRef.current;
    const captured = { token, sourceId: selectedSource.id, targetModel: target.model };
    setPreviewBusy(true);
    setHandoffResult('');
    void (async () => {
      try {
        const data = await fetchHandoffPreview(captured.sourceId, captured.targetModel);
        if (isStaleHandoffPreview(captured, previewTokenRef.current, handoffSourceId, handoffTarget)) return;
        if (data.sourceThreadId && data.sourceThreadId !== captured.sourceId) return;
        setPreviewData(data);
        setHandoffPreview({ target, content: handoffText.trim() });
        setHandoffRecord(null);
        setNavError('');
        if (!handoffConflict) {
          handoffRequestRef.current = '';
          setSubmittedRequestId('');
        }
        setHandoffConflict(false);
      } catch (e) {
        if (isStaleHandoffPreview(captured, previewTokenRef.current, handoffSourceId, handoffTarget)) return;
        setPreviewData(null);
        setHandoffPreview(null);
        setHandoffResult('预览失败：' + errorText(e));
      } finally {
        if (previewTokenRef.current === token) setPreviewBusy(false);
      }
    })();
  };

  const submitHandoff = () => {
    if (!selectedSource || !handoffPreview || !previewData || handoffBusy) return;
    if (!desktopConsole) {
      setHandoffResult('接续接口仅允许本机调用：请在桌面端发送（浏览器请求会被服务端本地限制拒绝）。');
      return;
    }
    if (previewData.sourceThreadId && previewData.sourceThreadId !== selectedSource.id) {
      setHandoffResult('预览已过期（源会话已变更），请重新预览。');
      setHandoffConflict(true);
      return;
    }
    if (previewData.targetModel && previewData.targetModel !== handoffPreview.target.model) {
      setHandoffResult('预览已过期（目标模型已变更），请重新预览。');
      setHandoffConflict(true);
      return;
    }
    if (!handoffRequestRef.current) handoffRequestRef.current = newRequestId('cmc-huddle-handoff');
    const requestId = handoffRequestRef.current;
    const preview = handoffPreview;
    const body = buildHandoffBody(selectedSource.id, preview.target, preview.content, requestId,
      previewData.previewHash || undefined, previewData.budgetBytes || undefined);
    setSubmittedRequestId(requestId);
    setHandoffBusy(true);
    setHandoffResult('');
    void (async () => {
      const outcome = await attemptHandoffSubmit(body);
      if (outcome.kind === 'recorded') {
        setHandoffRecord(outcome.receipt);
        setSubmittedRequestId(outcome.receipt.requestId || requestId);
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setHandoffPreview(null);
        setPreviewData(null);
        handoffRequestRef.current = '';
      } else if (outcome.kind === 'conflict') {
        setHandoffConflict(true);
        setHandoffUnknownLock(false);
        setHandoffPreview(null);
        setPreviewData(null);
        setHandoffResult(`发送被拒绝：${outcome.error}。请重新预览后仍用当前请求号提交。`);
      } else {
        setHandoffUnknownLock(true);
        setHandoffResult(`发送结果未知：${outcome.error}。请求号 ${requestId} 已保留，请先点「查询状态」核对，不要改输入重发。`);
      }
      setHandoffBusy(false);
    })();
  };

  const openTargetSession = () => {
    if (!handoffRecord?.childId || navBusy) return;
    setNavBusy(true);
    setNavError('');
    void (async () => {
      try {
        const result = await openHandoffChildSession(handoffRecord);
        if (result.ok) onClosePanel();
        else setNavError(result.error || '打开目标会话失败，会话未打开');
      } finally {
        setNavBusy(false);
      }
    })();
  };

  const queryHandoffStatus = () => {
    const requestId = handoffRecord?.requestId || submittedRequestId || handoffRequestRef.current;
    if (!requestId || !desktopConsole || handoffBusy) return;
    setHandoffBusy(true);
    void (async () => {
      const outcome = await attemptHandoffQuery(requestId);
      if (outcome.kind === 'recorded') {
        setHandoffRecord(outcome.receipt);
        setSubmittedRequestId(outcome.receipt.requestId || requestId);
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setHandoffResult('');
      } else if (outcome.kind === 'missing') {
        setHandoffUnknownLock(false);
        setHandoffConflict(false);
        setSubmittedRequestId('');
        handoffRequestRef.current = '';
        setHandoffResult(`服务端无此接续记录（${requestId}），可重新预览后提交。`);
      } else {
        setHandoffResult('查询失败：' + outcome.error);
      }
      setHandoffBusy(false);
    })();
  };

  React.useEffect(() => {
    const requestId = handoffRecord?.requestId || submittedRequestId;
    if (!open || !requestId) return;
    if (handoffRecord && handoffStateLabel(handoffRecord.state).terminal) return;
    if (!handoffRecord && !handoffUnknownLock && !handoffConflict) return;
    const timer = setInterval(() => {
      if (document.hidden || !desktopConsole) return;
      void attemptHandoffQuery(requestId).then((outcome) => {
        if (outcome.kind === 'recorded') {
          setHandoffRecord(outcome.receipt);
          setSubmittedRequestId(outcome.receipt.requestId || requestId);
          setHandoffUnknownLock(false);
          setHandoffConflict(false);
        } else if (outcome.kind === 'missing' && handoffUnknownLock) {
          setHandoffUnknownLock(false);
          setSubmittedRequestId('');
          handoffRequestRef.current = '';
          setHandoffResult(`服务端无此接续记录（${requestId}），可重新预览后提交。`);
        }
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [open, handoffRecord?.requestId, handoffRecord?.state, submittedRequestId, handoffUnknownLock, handoffConflict, desktopConsole]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <details style={styles.detailSection}>
      <summary style={styles.summary}>跨 Harness 接续</summary>
      <label style={{ display: 'block', marginTop: '6px' }}>
        <span style={styles.rowMeta}>源会话</span>
        <select
          style={{ ...styles.input, width: '100%' }} aria-label="接续源会话"
          value={handoffSourceId}
          disabled={!sourceOptions.length || sourceBusy || previewBusy || handoffBusy || handoffUnknownLock}
          onChange={(e) => { setHandoffSourceId(e.target.value); invalidateHandoffPreview(); }}
        >
          <option value="">{sourceBusy ? '正在读取近期会话…' : sourceOptions.length ? '请选择源会话' : '暂无可用源会话'}</option>
          {sourceOptions.map((o) => (
            <option key={o.id} value={o.id}>{o.title}{o.harness ? ' · ' + o.harness : ''}{o.projectName ? ' · ' + o.projectName : ''}{o.status ? ' · ' + statusLabel(o.status) : ''}</option>
          ))}
        </select>
      </label>
      {sourceError ? (
        <div>
          <p style={styles.error} role="alert">源会话读取失败：{sourceError}</p>
          <button type="button" style={styles.smallButton} disabled={sourceBusy} onClick={() => { sourcesAttemptedRef.current = false; void loadSources(); }}>重新读取源会话</button>
        </div>
      ) : null}
      {!sourceBusy && !sourceOptions.length && !sourceError ? <p style={styles.note}>暂无已结束的带项目会话；单聊完成一轮对话后这里会自动列出。</p> : null}
      <label style={{ display: 'block' }}>
        <span style={styles.rowMeta}>目标模型</span>
        <select
          style={{ ...styles.input, width: '100%' }} aria-label="接续目标模型"
          value={handoffTarget}
          disabled={!handoffOptions.length || previewBusy || handoffBusy || handoffUnknownLock}
          onChange={(e) => { setHandoffTarget(e.target.value); invalidateHandoffPreview(); }}
        >
          <option value="">{catalogBusy ? '正在读取模型目录…' : handoffOptions.length ? '请选择目标' : '暂无可用目标模型'}</option>
          {handoffOptions.map((t) => (
            <option key={t.model} value={t.model}>{t.harness ? t.harness + ' · ' : ''}{t.label}{t.activeLabel ? `（活动目标：${t.activeLabel}）` : ''}</option>
          ))}
        </select>
      </label>
      {catalogError ? (
        <div>
          <p style={styles.error} role="alert">模型目录读取失败：{catalogError}</p>
          <button type="button" style={styles.smallButton} disabled={catalogBusy} onClick={() => { catalogAttemptedRef.current = false; void loadCatalog(true); }}>重新读取目录</button>
        </div>
      ) : null}
      <label style={{ display: 'block' }}>
        <span style={styles.rowMeta}>接续说明（可选）</span>
        <input
          style={{ ...styles.input, width: '100%' }} aria-label="交接内容"
          value={handoffText} placeholder="留空则用服务端默认接续说明" disabled={previewBusy || handoffBusy || handoffUnknownLock}
          onChange={(e) => { setHandoffText(e.target.value); invalidateHandoffPreview(); }}
        />
      </label>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        <button type="button" style={styles.smallButton} disabled={!selectedSource || !handoffTarget || previewBusy || handoffBusy || handoffUnknownLock} onClick={previewHandoff}>{previewBusy ? '读取预览中…' : '预览交接'}</button>
        <button type="button" style={styles.smallButton} disabled={!handoffPreview || handoffBusy || !desktopConsole || handoffUnknownLock} title={!desktopConsole ? '接续接口仅允许本机调用，请在桌面端发送' : handoffUnknownLock ? '结果未知：请先查询状态核对' : undefined} onClick={submitHandoff}>{handoffBusy ? '提交中…' : '发送交接'}</button>
        {canQueryHandoff(handoffRecord, submittedRequestId) ? <button type="button" style={styles.smallButton} disabled={handoffBusy || !desktopConsole} onClick={queryHandoffStatus}>查询状态</button> : null}
      </div>
      {!desktopConsole ? <p style={styles.note}>接续与预览接口仅允许本机调用：请在桌面端进行预览、发送与状态查询。</p> : null}
      {submittedRequestId && !handoffRecord ? (
        <p style={styles.rowMeta} role="status">已提交请求号：{submittedRequestId}{handoffUnknownLock ? '（结果未知，输入已锁定，请先查询状态核对）' : handoffConflict ? '（预览已过期，可重新预览并用同一请求号提交）' : ''}</p>
      ) : null}
      {handoffPreview && previewData ? (
        <div style={{ ...styles.card, marginTop: '8px' }}>
          <p style={styles.pre}>源：{selectedSource?.title || selectedSource?.id} → 目标：{handoffPreview.target.label}（{handoffPreview.target.model}）</p>
          <p style={styles.pre}>接续说明：{handoffPreview.content || '（未填，服务端使用默认接续说明）'}</p>
          {handoffPreview.target.effort ? <p style={styles.rowMeta}>推理强度：目录默认 {handoffPreview.target.effort}</p> : null}
          <p style={styles.rowMeta}>以下为服务端实际将交接的文本（只读预览，未派发）：已选 {previewData.selectedItemIds.length} 条 · 省略 {previewData.omittedCount} 条 · 共 {previewData.itemCount} 条 · 预算 {previewData.budgetBytes}B{previewData.coveredFrom ? ` · 覆盖 ${previewData.coveredFrom} … ${previewData.coveredTo}` : ''}。</p>
          <pre style={{ ...styles.pre, maxHeight: '240px', overflow: 'auto', margin: '6px 0' }}>{previewData.context}</pre>
          <p style={styles.rowMeta}>尚未发送。点「发送交接」才会按此预览提交（源有新变化时服务端会拒绝过期预览）。</p>
        </div>
      ) : null}
      {handoffRecord ? (
        <div style={{ ...styles.card, marginTop: '8px' }} role="status">
          <p style={styles.pre}>服务端回执状态：{handoffStateLabel(handoffRecord.state).label}（原始状态：{handoffRecord.state}）</p>
          {handoffRecord.taskId ? <p style={styles.rowMeta}>任务：{handoffRecord.taskId}</p> : null}
          <p style={styles.rowMeta}>历史覆盖：已选 {handoffRecord.selectedCount} 条 · 省略 {handoffRecord.omittedCount} 条{handoffRecord.coveredFrom ? ` · ${handoffRecord.coveredFrom} … ${handoffRecord.coveredTo}` : ''} · 预算 {handoffRecord.budgetBytes}B</p>
          {handoffRecord.error ? <p style={styles.error} role="alert">{handoffRecord.error}</p> : null}
          {handoffRecord.childId ? (
            <div>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" style={styles.smallButton} disabled={navBusy} onClick={openTargetSession}>{navBusy ? '打开中…' : '打开目标会话'}</button>
                <span style={styles.rowMeta}>{handoffRecord.childId}</span>
              </div>
              {navError ? <p style={styles.error} role="alert">目标会话未打开：{navError}</p> : null}
            </div>
          ) : <p style={styles.rowMeta}>尚无目标会话编号（任务未返回子会话时不显示入口）。</p>}
        </div>
      ) : null}
      {handoffResult ? <p style={styles.error} role="alert">{handoffResult}</p> : null}
    </details>
  );
}
