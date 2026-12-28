// @cmc/huddle Agent Hive 房间模式面板：分工看板 / 盲答对比 / 席位五档权限 / 建房提案审批。
import * as React from 'react';
import type { AgentNode, GroupEvent } from './types';
import { huddleApi, withTimeout, REQUEST_TIMEOUT_MS, errorText } from './shared';
import { styles } from './styles';
import { agentLabel } from './agent-view-model';

export type HiveSeatTier = 'ask' | 'plan' | 'readonly' | 'auto_edit' | 'full';
const SEAT_TIERS: Array<{ id: HiveSeatTier; label: string }> = [
  { id: 'ask', label: '询问' },
  { id: 'plan', label: '规划' },
  { id: 'readonly', label: '只读' },
  { id: 'auto_edit', label: '自动编辑' },
  { id: 'full', label: '完全' },
];

interface RoomTask {
  taskId: string;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  files: string[];
  revision: number;
  reviewRound: number;
}

interface BlindAnswer {
  id: string;
  fromAgentId: string | null;
  text: string;
  createdAt: string;
}

interface BlindRound {
  roundId: string;
  promptEventId: string;
  participantIds: string[];
  submittedIds: string[];
  answers?: BlindAnswer[];
  status: 'open' | 'revealed';
  createdAt: string;
  revealedAt: string | null;
}

interface SeatPolicy {
  groupId: string;
  agentId: string;
  tier: HiveSeatTier;
}

interface RoomProposal {
  proposalId: string;
  callerAgentId: string;
  title: string;
  mode: string;
  memberAgentIds: string[];
  status: string;
}

interface ApprovalRuleRow {
  id: string;
  scope: 'turn' | 'group';
  agentId: string | null;
  approvalType: string;
  pattern: string | null;
  decision: 'accept' | 'decline';
}

export function HiveRoomPanel({ groupId, members, events, disabled }: {
  groupId: string;
  members: AgentNode[];
  events: GroupEvent[];
  disabled: boolean;
}) {
  const [tab, setTab] = React.useState<'board' | 'blind' | 'seats' | 'rules'>('board');
  const [tasks, setTasks] = React.useState<RoomTask[]>([]);
  const [rounds, setRounds] = React.useState<BlindRound[]>([]);
  const [policies, setPolicies] = React.useState<Record<string, HiveSeatTier>>({});
  const [proposals, setProposals] = React.useState<RoomProposal[]>([]);
  const [rules, setRules] = React.useState<ApprovalRuleRow[]>([]);
  const [newTaskTitle, setNewTaskTitle] = React.useState('');
  const [newTaskFiles, setNewTaskFiles] = React.useState('');
  const [blindPrompt, setBlindPrompt] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const loadSeqRef = React.useRef(0);

  const loadAll = React.useCallback(async () => {
    if (!groupId) return;
    const seq = ++loadSeqRef.current;
    try {
      const [tRes, bRes, pRes, prRes, rRes] = await Promise.all([
        withTimeout(huddleApi('GET', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi('GET', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/blind-rounds`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi('GET', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/policies`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi('GET', `/api/console-management/huddle/proposals?status=pending`), REQUEST_TIMEOUT_MS),
        withTimeout(huddleApi('GET', `/api/console-management/huddle/approval-rules?groupId=${encodeURIComponent(groupId)}`), REQUEST_TIMEOUT_MS),
      ]);
      if (seq !== loadSeqRef.current) return;
      setTasks(((tRes as { tasks?: RoomTask[] })?.tasks) ?? []);
      setRounds(((bRes as { rounds?: BlindRound[] })?.rounds) ?? []);
      const pMap: Record<string, HiveSeatTier> = {};
      for (const row of ((pRes as { seatPolicies?: SeatPolicy[] })?.seatPolicies) ?? []) {
        pMap[row.agentId] = row.tier;
      }
      setPolicies(pMap);
      setProposals(((prRes as { proposals?: RoomProposal[] })?.proposals) ?? []);
      setRules(((rRes as { rules?: ApprovalRuleRow[] })?.rules) ?? []);
      setError('');
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(errorText(e));
    }
  }, [groupId]);

  React.useEffect(() => {
    loadSeqRef.current += 1;
    setTasks([]);
    setRounds([]);
    setPolicies({});
    setProposals([]);
    setRules([]);
    setNewTaskTitle('');
    setNewTaskFiles('');
    setBlindPrompt('');
    setError('');
    setBusy(false);
    void loadAll();
  }, [groupId, loadAll]);

  const addTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title || busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      const files = newTaskFiles.split(',').map((s) => s.trim()).filter(Boolean);
      await withTimeout(huddleApi('POST', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks`, {
        tasks: [{ title, files }],
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setNewTaskTitle('');
      setNewTaskFiles('');
      await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  const completeTask = async (task: RoomTask, nextStatus: 'done' | 'closed' | 'open' = 'done') => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi('POST', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
        expectedRevision: task.revision,
        status: nextStatus,
      }), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  const startBlind = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = blindPrompt.trim();
    if (!prompt || busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi('POST', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/blind-rounds`, {
        prompt,
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setBlindPrompt('');
      await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  const setTier = async (agentId: string, tier: HiveSeatTier) => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi('PATCH', `/api/console-management/huddle/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(agentId)}/policy`, {
        tier,
      }), REQUEST_TIMEOUT_MS);
      if (seq !== loadSeqRef.current) return;
      setPolicies((prev) => ({ ...prev, [agentId]: tier }));
      setError('');
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  const decideProposal = async (proposalId: string, decision: 'approved' | 'rejected') => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi('POST', `/api/console-management/huddle/proposals/${encodeURIComponent(proposalId)}/decide`, {
        decision,
      }), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  const revokeRule = async (ruleId: string) => {
    if (busy) return;
    const seq = loadSeqRef.current;
    setBusy(true);
    try {
      await withTimeout(huddleApi('DELETE', `/api/console-management/huddle/approval-rules/${encodeURIComponent(ruleId)}`), REQUEST_TIMEOUT_MS);
      if (seq === loadSeqRef.current) await loadAll();
    } catch (err) {
      if (seq === loadSeqRef.current) setError(errorText(err));
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '6px 0' }}>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" style={styles.smallButton} disabled={tab === 'board'} onClick={() => setTab('board')}>分工看板 ({tasks.length})</button>
        <button type="button" style={styles.smallButton} disabled={tab === 'blind'} onClick={() => setTab('blind')}>盲答对比 ({rounds.length})</button>
        <button type="button" style={styles.smallButton} disabled={tab === 'seats'} onClick={() => setTab('seats')}>席位权限</button>
        <button type="button" style={styles.smallButton} disabled={tab === 'rules'} onClick={() => setTab('rules')}>审批规则 ({rules.length})</button>
        <button type="button" style={styles.smallButton} disabled={busy} onClick={() => void loadAll()}>刷新</button>
      </div>
      {error ? <p style={styles.error} role="alert">{error}</p> : null}

      {proposals.length ? (
        <div style={styles.card}>
          <b>待审批建房提案</b>
          {proposals.map((p) => (
            <div key={p.proposalId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
              <span style={styles.rowMeta}>{p.title}（{p.mode} · {p.memberAgentIds.length} 人）</span>
              <span style={{ display: 'flex', gap: '4px' }}>
                <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void decideProposal(p.proposalId, 'approved')}>建房</button>
                <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void decideProposal(p.proposalId, 'rejected')}>驳回</button>
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'board' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <form onSubmit={addTask} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input style={{ ...styles.input, margin: 0, flex: '1 1 160px' }} placeholder="新任务标题" value={newTaskTitle} onChange={(e) => setNewTaskTitle(e.target.value)} />
            <input style={{ ...styles.input, margin: 0, flex: '1 1 140px' }} placeholder="负责文件（逗号分隔）" value={newTaskFiles} onChange={(e) => setNewTaskFiles(e.target.value)} />
            <button type="submit" style={styles.smallButton} disabled={disabled || busy || !newTaskTitle.trim()}>添加任务</button>
          </form>
          {tasks.map((t) => (
            <div key={t.taskId} style={{ ...styles.card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <div>
                <b>{t.title}</b>
                <div style={styles.rowMeta}>
                  {t.status} · v{t.revision}{t.assigneeAgentId ? ` · ${t.assigneeAgentId}` : ''}{t.files.length ? ` · ${t.files.join(', ')}` : ''}
                </div>
              </div>
              {t.status === 'reviewing' ? (
                <span style={{ display: 'flex', gap: '4px' }}>
                  <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void completeTask(t, 'closed')}>通过结项</button>
                  <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void completeTask(t, 'open')}>打回重做</button>
                </span>
              ) : t.status !== 'done' && t.status !== 'closed' ? (
                <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void completeTask(t, 'done')}>标为完成</button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'blind' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <form onSubmit={startBlind} style={{ display: 'flex', gap: '6px' }}>
            <input style={{ ...styles.input, margin: 0, flex: '1 1 auto' }} placeholder="发起独立盲答题目" value={blindPrompt} onChange={(e) => setBlindPrompt(e.target.value)} />
            <button type="submit" style={styles.smallButton} disabled={disabled || busy || !blindPrompt.trim()}>发起盲答</button>
          </form>
          {rounds.map((r) => {
            const answers = Array.isArray(r.answers) && r.answers.length
              ? r.answers
              : events.filter((ev) => (ev as GroupEvent & { blindRoundId?: string }).blindRoundId === r.roundId);
            return (
              <div key={r.roundId} style={styles.card}>
                <b>轮次 {r.roundId} · {r.status === 'revealed' ? '已揭晓' : '盲答中 · 仅人类可见'}</b>
                <div style={styles.rowMeta}>已提交 {r.submittedIds.length}/{r.participantIds.length}</div>
                {answers.length ? (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '6px', marginTop: '6px' }}>
                    {answers.map((ans) => (
                      <div key={ans.id} style={{ padding: '6px', borderRadius: '6px', background: 'rgba(128,128,128,.08)' }}>
                        <div style={styles.rowMeta}>{ans.fromAgentId || '未知成员'}</div>
                        <div style={{ whiteSpace: 'pre-wrap' }}>{ans.text}</div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {tab === 'seats' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {members.map((m) => (
            <div key={m.agentId} style={{ ...styles.card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span>
                <b>{agentLabel(m)}</b> <span style={styles.rowMeta}>({m.harness})</span>
              </span>
              <select
                aria-label={`席位权限 ${agentLabel(m)}`}
                style={{ ...styles.input, margin: 0, width: 'auto' }}
                value={policies[m.agentId] ?? 'ask'}
                disabled={disabled || busy}
                onChange={(e) => void setTier(m.agentId, e.target.value as HiveSeatTier)}
              >
                {SEAT_TIERS.map((tier) => (
                  <option key={tier.id} value={tier.id}>{tier.label}</option>
                ))}
              </select>
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'rules' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {rules.length ? rules.map((r) => (
            <div key={r.id} style={{ ...styles.card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <div>
                <b>{r.pattern || r.approvalType}</b>
                <div style={styles.rowMeta}>{r.scope === 'group' ? '本房' : '本轮'} · {r.decision === 'accept' ? '允许' : '拒绝'}{r.agentId ? ` · ${r.agentId}` : ''}</div>
              </div>
              <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => void revokeRule(r.id)}>撤销</button>
            </div>
          )) : <p style={styles.note}>当前房间暂无批量审批规则。</p>}
        </div>
      ) : null}
    </div>
  );
}
