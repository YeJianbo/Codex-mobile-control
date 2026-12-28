// @cmc/huddle 对话与群通信视图：点对点会话历史（ContactHistory）、群事件流与命令回执卡。
import * as React from 'react';
import type {
  AgentNode,
  CommandCard,
  ComposerCard,
  Contact,
  DirectMessage,
  GroupEvent,
  HuddleSnapshot,
  HuddleViewId,
  WorkGroup,
} from './types';
import {
  errorText,
  eventKindLabel,
  huddleApi,
  kindLabel,
  REQUEST_TIMEOUT_MS,
  statusLabel,
  timeText,
  timeTextSec,
  withTimeout,
} from './shared';
import { styles } from './styles';
import { activeMembers, extractTaskTitle } from './agent-view-model';

export const BROADCAST_TARGET = '__broadcast__';

export function extractBroadcastMentions(text: string, memberIds: string[]): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/@([^\s@,，。；;!?！？:：]+)/g)) {
    const token = match[1];
    if (memberIds.includes(token) && !found.includes(token)) found.push(token);
  }
  return found;
}

export function ContactHistory({ sessionId, name, peer, selectedId, onSelect, preview }: {
  sessionId: string; name: string; peer?: Contact; selectedId?: string; onSelect?: (contact: Contact) => void; preview?: boolean;
}) {
  const [contacts, setContacts] = React.useState<Contact[]>([]);
  const [messages, setMessages] = React.useState<DirectMessage[]>([]);
  const [cursor, setCursor] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(true);
  const ticket = React.useRef(0);
  const load = async (before = '') => {
    const current = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const path = 'conversations?sessionId=' + encodeURIComponent(sessionId) + '&limit=' + (preview ? 3 : 50)
        + (peer ? '&peerId=' + encodeURIComponent(peer.peerId) : '') + (before ? '&cursor=' + encodeURIComponent(before) : '');
      const page = await withTimeout(huddleApi('GET', path), REQUEST_TIMEOUT_MS) as { peers?: Contact[]; messages?: DirectMessage[]; nextCursor?: string };
      if (ticket.current !== current) return;
      if (peer) {
        if (!Array.isArray(page.messages)) throw Error('无法读取消息');
        const rows = page.messages;
        const newestFirst = [...rows].reverse();
        setMessages((prev) => before ? [...new Map([...prev, ...newestFirst].map((row) => [row.id, row])).values()] : newestFirst);
      } else {
        if (!Array.isArray(page.peers)) throw Error('无法读取联系人');
        const rows = page.peers;
        setContacts((prev) => before ? [...new Map([...prev, ...rows].map((row) => [row.peerId, row])).values()] : rows);
      }
      setCursor(page.nextCursor || '');
    } catch (e) {
      if (ticket.current === current) setError(errorText(e));
    } finally {
      if (ticket.current === current) setBusy(false);
    }
  };
  // Keyed by both endpoints; never display a previous peer's late reply.
  React.useEffect(() => { void load(); return () => { ++ticket.current; }; }, [sessionId, peer?.peerId]);
  const more = cursor && !preview ? <button type="button" style={styles.smallButton} disabled={busy} onClick={() => void load(cursor)}>{peer ? '更早的消息' : '更多联系人'}</button> : null;
  return (
    <section className="cmc-huddle-contacts">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
        <b style={styles.rowTitle}>{peer ? name + ' ↔ ' + peer.name : '最近联系'}</b>
        {!preview || error ? <button type="button" style={styles.smallButton} disabled={busy} onClick={() => void load()}>{busy ? '加载中…' : error ? '重试' : '刷新'}</button> : null}
      </div>
      {error && <div role="alert" style={styles.error}>{error}</div>}
      {!busy && !error && !(peer ? messages.length : contacts.length) && <span style={styles.note}>暂无往来消息</span>}
      {contacts.map((contact) => (
        <button
          key={contact.peerId} type="button" className={'cmc-huddle-work-card' + (contact.peerId === selectedId ? ' is-selected' : '')}
          onClick={() => onSelect?.(contact)}
        >
          <span className="cmc-huddle-contact-title"><strong>{contact.name}</strong><span>{contact.count} 条</span><time>{timeText(contact.createdAt)}</time></span>
          <span className="cmc-huddle-work-note">{contact.preview}</span>
        </button>
      ))}
      {peer && messages.map((msg) => {
        const outbound = msg.direction === 'outgoing';
        const status = msg.deliveryState === 'processed' ? '已处理'
          : msg.deliveryState === 'replied' ? (msg.processedAt ? '已回复 · 已处理' : '已回复')
          : msg.deliveryState === 'read' ? '已读'
          : msg.deliveryState === 'injected' ? '已注入'
          : msg.deliveryState === 'replaced' ? '已替换'
          : msg.deliveryState === 'failed' ? '失败'
          : msg.deliveryState === 'expired' ? '已过期'
          : msg.state === 'read' ? '已读' : '';
        return (
          <article key={msg.id} title={timeTextSec(msg.createdAt)} className={'cmc-huddle-message' + (outbound ? ' is-out' : '')}>
            <div className="cmc-huddle-contact-title">
              <strong>{outbound ? name : peer.name}</strong>
              {status ? <span>{status}</span> : null}
              <span className="cmc-huddle-kind">{msg.kind === 'ask' ? '询问' : msg.kind === 'reply' ? '回复' : msg.kind === 'tell' ? '告知' : '消息'}</span>
            </div>
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{msg.text}</div>
          </article>
        );
      })}
      {more}
    </section>
  );
}

export function renderComposerCards(composerCardList: ComposerCard[], onDismiss: (id: string) => void) {
  if (!composerCardList.length) return null;
  return (
    <section aria-label="命令回执" style={{ padding: '0 16px', flex: 'none', minWidth: '0' }}>
      {composerCardList.map((c) => (
        <div key={c.id} style={{ borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))', padding: '6px 0', minWidth: '0' }}>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'baseline', minWidth: '0' }}>
            <span style={{ ...styles.rowTitle, fontWeight: 600 }}>{c.kind} · {c.title}</span>
            <span style={{ ...styles.rowMeta, flex: 'none' }}>{c.status === 'ok' ? '已确认' : c.status === 'pending' ? '发送中…' : '失败'}</span>
            <button type="button" style={styles.smallButton} aria-label="关闭回执" onClick={() => onDismiss(c.id)}>关闭</button>
          </div>
          <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{c.body}</p>
        </div>
      ))}
    </section>
  );
}

export function renderCommList(opts: {
  open: boolean;
  snapshot: HuddleSnapshot | null;
  commGroups: boolean;
  setCommGroups: (v: boolean) => void;
  setDetailOpen: (v: boolean) => void;
  commId: string;
  commName: string;
  commPeer: Contact | undefined;
  commSessions: Map<string, AgentNode>;
  commLabel: (agent?: AgentNode) => string;
  gitMountedSessionId: string;
  pickSession: (id: string, peer?: Contact) => void;
  contactGroups: WorkGroup[];
  selectedGroupId: string;
  selectGroupManually: (groupId: string) => void;
}) {
  const {
    open, snapshot, commGroups, setCommGroups, setDetailOpen,
    commId, commName, commPeer, commSessions, commLabel, gitMountedSessionId,
    pickSession, contactGroups, selectedGroupId, selectGroupManually,
  } = opts;
  return (
    <>
      <div className="cmc-huddle-agents-segments" role="group" aria-label="通信范围">
        <button type="button" className="cmc-huddle-agents-segment" aria-pressed={!commGroups} onClick={() => { setCommGroups(false); setDetailOpen(false); }}>会话</button>
        <button type="button" className="cmc-huddle-agents-segment" aria-pressed={commGroups} onClick={() => { setCommGroups(true); setDetailOpen(false); }}>协作组</button>
      </div>
      {!commGroups ? (
        <>
          <select aria-label="查看会话" style={{ ...styles.input, width: '100%', margin: '8px 0' }} value={commId} onChange={(e) => pickSession(e.target.value)}>
            {commId && !snapshot?.agents.some((a) => a.sessionId === commId) && <option value={commId}>{commName}</option>}
            {[...commSessions.values()].map((a) => <option key={a.sessionId} value={a.sessionId}>{commLabel(a)}{a.sessionId === gitMountedSessionId ? ' · 当前' : ''}</option>)}
          </select>
          {open && commId ? (
            <ContactHistory key={commId} sessionId={commId} name={commName} selectedId={commPeer?.peerId} onSelect={(peer) => pickSession(commId, peer)} />
          ) : <p style={styles.note}>选择会话</p>}
        </>
      ) : (
        <>
          {contactGroups.map((group) => (
            <button
              key={group.groupId} type="button"
              style={{ ...styles.row, ...(selectedGroupId === group.groupId ? styles.rowSelected : null) }}
              aria-pressed={selectedGroupId === group.groupId ? 'true' : 'false'}
              onClick={() => { selectGroupManually(group.groupId); setDetailOpen(true); }}
            >
              <span style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
                <span style={styles.badge}>{kindLabel(group.kind)}</span>
                <span style={styles.rowTitle} title={group.title}>{extractTaskTitle(group.title) || group.title}</span>
                <span>{statusLabel(group.status)}</span>
              </span>
              <span style={styles.rowMetaLine}>{activeMembers(group).length} 个成员</span>
            </button>
          ))}
          {snapshot && !contactGroups.length ? <p style={styles.note}>暂无协作组。</p> : null}
        </>
      )}
    </>
  );
}

export function renderCommDetail(opts: {
  open: boolean;
  view: HuddleViewId;
  commGroups: boolean;
  commPeer: Contact | undefined;
  commId: string;
  commName: string;
  hasContactGroup: boolean;
  selectedGroup: WorkGroup | null;
  events: GroupEvent[];
  eventsCursor: string | null;
  eventsError: string;
  eventsBusy: boolean;
  loadEvents: (groupId: string, cursor: string | null, append: boolean) => Promise<void>;
  focusedAgentId: string;
  agentNameById: (id: string) => string;
  commandRef: React.RefObject<HTMLInputElement | null>;
  composerTarget: string;
  setComposerTarget: (v: string) => void;
  composerText: string;
  setComposerText: (v: string) => void;
  unavailable: boolean;
  submitComposer: () => void;
  cards: CommandCard[];
  retryCard: (card: CommandCard) => void;
}) {
  const {
    open, view, commGroups, commPeer, commId, commName,
    hasContactGroup, selectedGroup, events, eventsCursor, eventsError, eventsBusy,
    loadEvents, focusedAgentId, agentNameById, commandRef,
    composerTarget, setComposerTarget, composerText, setComposerText,
    unavailable, submitComposer, cards, retryCard,
  } = opts;
  return (
    <>
      {!commGroups ? (open && view === 'comm' && commPeer && commId
        ? <ContactHistory key={JSON.stringify([commId, commPeer.peerId])} sessionId={commId} name={commName} peer={commPeer} />
        : <p style={styles.note}>选择联系人</p>) : (
        <>
          <div style={styles.sectionTitle}>{hasContactGroup && selectedGroup ? `通信 · ${extractTaskTitle(selectedGroup.title) || selectedGroup.title}` : '通信'}</div>
          {!hasContactGroup || !selectedGroup ? <p style={styles.note}>选择协作组</p> : (
            <>
              {eventsError ? <p style={styles.error} role="alert">{eventsError}</p> : null}
              {!events.length && !eventsBusy ? <p style={styles.note}>暂无消息。</p> : null}
              {events.map((e) => (
                <p key={e.id} style={{ margin: '6px 0' }}>
                  <b>{e.fromAgentId === focusedAgentId ? '我方' : e.fromAgentId ? agentNameById(e.fromAgentId) : '系统'}</b>
                  {e.toAgentId ? <span> → {agentNameById(e.toAgentId)}</span> : null}
                  <span style={styles.badge}>{eventKindLabel(e.kind)}</span>
                  {e.blindRoundId ? <span style={styles.badge} title={e.blindRoundId}>盲答</span> : null}
                  {e.mentions && e.mentions.length > 0 ? (
                    <span style={styles.badge} title={e.mentions.map(agentNameById).join('、')}>
                      @{e.mentions.length}
                    </span>
                  ) : null}
                  <span style={styles.rowMeta}> {timeText(e.createdAt)}</span>
                  <span style={{ display: 'block', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{e.text}</span>
                </p>
              ))}
              {eventsCursor ? (
                <button type="button" style={styles.smallButton} disabled={eventsBusy} onClick={() => void loadEvents(selectedGroup.groupId, eventsCursor, true)}>
                  更早的消息
                </button>
              ) : null}
              {selectedGroup.memberAgentIds.length > 0 && (
                <form
                  style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', paddingTop: '10px' }}
                  onSubmit={(e) => { e.preventDefault(); submitComposer(); }}
                >
                  <select
                    aria-label="消息目标" style={{ ...styles.input, margin: 0 }}
                    value={composerTarget} onChange={(e) => setComposerTarget(e.target.value)}
                  >
                    <option value={BROADCAST_TARGET}>群播（仅唤醒 @提及）</option>
                    {selectedGroup.memberAgentIds.map((id) => <option key={id} value={id}>{agentNameById(id)}</option>)}
                  </select>
                  <input
                    ref={commandRef} aria-label="联调命令输入" style={{ ...styles.input, margin: 0, flex: '1 1 160px', minWidth: '0' }}
                    placeholder={composerTarget === BROADCAST_TARGET
                      ? '群播消息：输入 @成员ID 仅唤醒被点名者，否则仅记录不唤醒'
                      : '/huddle @目标 消息，或 /delegate harness/model 任务，或给所选目标发消息'}
                    value={composerText} onChange={(e) => setComposerText(e.target.value)}
                  />
                  <button type="submit" style={styles.smallButton} disabled={unavailable || !composerText.trim()}>发送</button>
                  {composerTarget === BROADCAST_TARGET && selectedGroup.memberAgentIds.length > 0 ? (
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', flexBasis: '100%' }} aria-label="快捷点名">
                      {selectedGroup.memberAgentIds.map((id) => (
                        <button
                          key={id}
                          type="button"
                          style={styles.smallButton}
                          onClick={() => {
                            const token = '@' + id;
                            if (!composerText.includes(token)) {
                              setComposerText((composerText ? composerText.trimEnd() + ' ' : '') + token + ' ');
                            }
                          }}
                        >
                          @{agentNameById(id)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </form>
              )}
            </>
          )}
        </>
      )}
      {cards.length ? (
        <div style={{ marginTop: '10px' }}>
          <div style={styles.sectionTitle}>命令回执</div>
          {cards.map((c) => (
            <details key={c.id} style={{ ...styles.card, marginBottom: '6px' }} open={c.status !== 'ok'}>
              <summary>{c.kind} · {c.title} · {c.status === 'ok' ? '已确认' : c.status === 'pending' ? '发送中…' : '失败'}</summary>
              <p style={styles.pre}>{c.body}</p>
              {c.status === 'error' && c.retryBody ? (
                <button type="button" style={styles.smallButton} onClick={() => retryCard(c)}>用同一请求重试</button>
              ) : null}
            </details>
          ))}
        </div>
      ) : null}
    </>
  );
}
