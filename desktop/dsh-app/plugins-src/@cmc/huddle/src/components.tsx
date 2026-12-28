// @cmc/huddle 通用可复用 UI 组件：图标、进度条、审批卡片、Agent 介入控件与并发设置。
import * as React from 'react';
import type {
  AgentAction,
  AgentNode,
  ConcurrencyPolicyView,
  ConcurrencyView,
  PendingInteraction,
  WorkGroup,
} from './types';
import { huddleApi, withTimeout, REQUEST_TIMEOUT_MS, agentActionLabel, errorText, str, timeText } from './shared';
import { styles } from './styles';
import { agentLabel } from './agent-view-model';
import { availableAgentActions } from './snapshot';
import {
  CONCURRENCY_DEFAULTS,
  CONCURRENCY_FIELDS,
  fetchConcurrencyPolicy,
  parseConcurrencyForm,
  saveConcurrencyPolicy,
} from './usage-concurrency';
import { wrapAnswers } from './commands';

/** 标题栏刷新图标（装饰，按钮 aria-label 给可达名）。 */
export function HuddleRefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}

export function HuddleMoreIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

export function stepsBar(group: WorkGroup) {
  const s = group.steps;
  if (!s || !s.total) return null;
  const pct = Math.min(100, Math.round((s.done / s.total) * 100));
  const extra = [
    s.running ? `${s.running} 执行中` : '',
    s.waiting ? `${s.waiting} 等待中` : '',
    s.queued ? `${s.queued} 排队中` : '',
    s.failed ? `${s.failed} 失败` : '',
  ].filter(Boolean).join(' · ');
  return (
    <div aria-label={`进度 ${s.done}/${s.total}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '6px 0 2px' }}>
        <div style={styles.barTrack}><div style={{ ...styles.barFill, width: pct + '%' }} /></div>
        <span style={styles.rowMeta}>{s.done}/{s.total} 步</span>
      </div>
      {extra ? <div style={styles.rowMeta}>{extra}</div> : null}
    </div>
  );
}

export function ApprovalCard({ item, disabled, busy, onRespond }: {
  item: PendingInteraction; disabled: boolean; busy: boolean;
  onRespond: (item: PendingInteraction, body: Record<string, unknown>) => void;
}) {
  const [answers, setAnswers] = React.useState<Record<string, string>>({});
  const questions = item.questions;
  const isQuestion = item.kind === 'question';
  return (
    <div style={styles.card} role="group" aria-label={item.summary}>
      <b>{item.summary}</b>
      <div style={styles.rowMeta}>
        {[item.projectName, item.agentId, timeText(item.createdAt)].filter(Boolean).join(' · ')}
      </div>
      {isQuestion && questions.length ? (
        <form onSubmit={(e) => { e.preventDefault(); onRespond(item, { answers: wrapAnswers(answers) }); }}>
          {questions.map((q, i) => {
            const qid = str(q.id) || String(i);
            return (
              <label key={qid} style={{ display: 'block' }}>
                <span>{str(q.question) || str(q.header) || '请回答'}</span>
                <input
                  style={{ ...styles.input, width: '100%' }} required autoComplete="off"
                  value={answers[qid] || ''}
                  onChange={(e) => setAnswers({ ...answers, [qid]: e.target.value })}
                />
              </label>
            );
          })}
          <button type="submit" style={styles.smallButton} disabled={disabled || busy}>提交回答</button>
        </form>
      ) : isQuestion ? (
        <p style={styles.note}>该问题缺少结构化题目，暂时无法在此提交回答。</p>
      ) : (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => onRespond(item, { decision: 'accept', scope: 'once' })}>允许</button>
          <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => onRespond(item, { decision: 'accept', scope: 'turn' })}>批准本轮</button>
          {item.groupId ? (
            <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => onRespond(item, { decision: 'accept', scope: 'group' })}>批准本房</button>
          ) : null}
          <button type="button" style={styles.smallButton} disabled={disabled || busy} onClick={() => onRespond(item, { decision: 'decline', scope: 'once' })}>拒绝</button>
        </div>
      )}
    </div>
  );
}

/**
 * 单 Agent 介入控件：动作以服务端 availableActions 为准（缺字段才按状态推导），steer 需先填说明。
 * 执行结果（成功/501 未接通/真实失败）由上层统一回显，这里只把意图交出去；聚焦区按 agentId 重挂载，引导草稿不跨人。
 */
export function AgentActionControls({ agent, disabled, busyAction, onAction }: {
  agent: AgentNode;
  disabled: boolean;
  busyAction: string;
  onAction: (agent: AgentNode, action: AgentAction, text?: string) => void;
}) {
  const [steerText, setSteerText] = React.useState('');
  const actions = availableAgentActions(agent);
  const busy = busyAction.startsWith(agent.agentId + ':');
  return (
    <span style={{ display: 'inline-flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
      {actions.includes('steer') ? (
        <span style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
          <input
            aria-label={`引导说明 ${agentLabel(agent)}`} placeholder="引导说明"
            style={{ ...styles.input, margin: 0, width: '120px' }}
            value={steerText} onChange={(e) => setSteerText(e.target.value)}
          />
          <button
            type="button" style={styles.smallButton} disabled={disabled || busy || !steerText.trim()}
            aria-label={`${agentActionLabel('steer')} ${agentLabel(agent)}`}
            onClick={() => onAction(agent, 'steer', steerText)}
          >{agentActionLabel('steer')}</button>
        </span>
      ) : null}
      {actions.filter((a) => a !== 'steer').map((action) => (
        <button
          key={action} type="button" style={styles.smallButton} disabled={disabled || busy}
          aria-label={`${agentActionLabel(action)} ${agentLabel(agent)}`}
          onClick={() => onAction(agent, action)}
        >{agentActionLabel(action)}{busyAction === agent.agentId + ':' + action ? '…' : ''}</button>
      ))}
    </span>
  );
}

/**
 * 并发设置折叠区（原生右栏）：首次展开才读取（不轮询、不随快照流重绘覆盖正在编辑的值），
 * 三维上限按正整数校验后只传 {globalMax, perParentMax, defaultPerHarness} 保存，
 * 运行/排队数字与失败反馈就地呈现；保存成功用 POST 回包刷新显示值。
 */
export function ConcurrencySettings() {
  const [view, setView] = React.useState<ConcurrencyView | null>(null);
  const [values, setValues] = React.useState<Record<keyof ConcurrencyPolicyView, string>>({
    globalMax: String(CONCURRENCY_DEFAULTS.globalMax),
    perParentMax: String(CONCURRENCY_DEFAULTS.perParentMax),
    defaultPerHarness: String(CONCURRENCY_DEFAULTS.defaultPerHarness),
  });
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [errorField, setErrorField] = React.useState<keyof ConcurrencyPolicyView | ''>('');
  const [saved, setSaved] = React.useState(false);
  const loadedRef = React.useRef(false);
  const ticketRef = React.useRef(0);

  const applyView = (next: ConcurrencyView) => {
    setView(next);
    setValues({
      globalMax: String(next.policy.globalMax),
      perParentMax: String(next.policy.perParentMax),
      defaultPerHarness: String(next.policy.defaultPerHarness),
    });
  };
  const load = async (force = false) => {
    if (loadedRef.current && !force) return;
    const ticket = ++ticketRef.current;
    setLoading(true);
    setError('');
    setErrorField('');
    try {
      const next = await fetchConcurrencyPolicy();
      if (ticket !== ticketRef.current) return;
      loadedRef.current = true;
      applyView(next);
    } catch (e) {
      if (ticket !== ticketRef.current) return;
      setError(errorText(e));
    } finally {
      if (ticket === ticketRef.current) setLoading(false);
    }
  };
  const onToggle = (event: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (event.currentTarget.open) void load();
  };
  const onChange = (key: keyof ConcurrencyPolicyView) => (event: React.ChangeEvent<HTMLInputElement>) => {
    setValues((prev) => ({ ...prev, [key]: event.target.value }));
    if (error) { setError(''); setErrorField(''); }
    if (saved) setSaved(false);
  };
  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if ((event.nativeEvent as InputEvent).isComposing || saving || loading) return;
    const parsed = parseConcurrencyForm(values);
    if (parsed.ok === false) {
      setError(parsed.message);
      setErrorField(parsed.field);
      setSaved(false);
      return;
    }
    setSaving(true);
    setError('');
    setErrorField('');
    void (async () => {
      try {
        const next = await saveConcurrencyPolicy(parsed.body);
        loadedRef.current = true;
        applyView(next);
        setSaved(true);
      } catch (e) {
        setError(errorText(e));
        setSaved(false);
      } finally {
        setSaving(false);
      }
    })();
  };
  return (
    <details onToggle={onToggle} style={{ borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))', padding: '6px 0' }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
        并发设置
        {view ? (
          <span style={{ ...styles.rowMeta, marginLeft: '8px', fontWeight: 400 }}>
            运行 {view.activeCount ?? '?'} · 排队 {view.queuedCount ?? '?'}
          </span>
        ) : null}
      </summary>
      <form aria-label="并发设置" noValidate onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '2px', paddingTop: '6px' }}>
        {loading && !view ? <p style={styles.note} role="status">正在读取…</p> : null}
        {CONCURRENCY_FIELDS.map(({ key, label }) => (
          <div key={key} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <label htmlFor={'cmc-huddle-concurrency-' + key} style={{ flex: '0 0 118px' }}>{label}</label>
            <input
              id={'cmc-huddle-concurrency-' + key}
              name={key}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              required
              aria-invalid={errorField === key ? 'true' : 'false'}
              aria-describedby={errorField === key ? 'cmc-huddle-concurrency-error' : undefined}
              style={{ ...styles.input, margin: 0, flex: '1 1 auto', minWidth: '0', width: '100%' }}
              value={values[key]}
              onChange={onChange(key)}
              disabled={loading || saving}
            />
          </div>
        ))}
        {error ? <p id="cmc-huddle-concurrency-error" style={{ ...styles.error, padding: '2px 0' }} role="alert">{error}</p> : null}
        {saved && !error ? <p style={{ ...styles.note, padding: '2px 0' }} role="status">已保存</p> : null}
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', paddingTop: '4px' }}>
          <button type="submit" style={styles.smallButton} disabled={loading || saving}>{saving ? '保存中…' : '保存'}</button>
          {!view && !loading ? <button type="button" style={styles.smallButton} onClick={() => void load(true)}>重新读取</button> : null}
        </div>
      </form>
    </details>
  );
}

const deliveryFields=[
  ['tellWakeThreshold','告知唤醒阈值（条）',1,16],
  ['mergeDelayMs','合并等待（毫秒）',100,5000],
  ['askReminderSeconds','提问提醒间隔（秒）',10,3600],
  ['askTtlHours','提问有效期（小时）',1,168],
] as const;
type MailSettings=Record<typeof deliveryFields[number][0],number>&{autoRead:boolean};

export function HuddleMessageSettings(){
  const [settings,setSettings]=React.useState<MailSettings>();
  const [busy,setBusy]=React.useState(false);
  const [error,setError]=React.useState('');
  const [saved,setSaved]=React.useState(false);
  const [version,setVersion]=React.useState(0);
  async function request(patch?:Partial<MailSettings>){
    if(busy)return;
    setBusy(true);setError('');setSaved(false);
    try{
      const data=await withTimeout(huddleApi(patch?'POST':'GET','/api/mobile-management/huddle/settings',patch),REQUEST_TIMEOUT_MS) as MailSettings;
      if(typeof data?.autoRead!=='boolean'||deliveryFields.some(([key])=>!Number.isInteger(data[key])))throw Error('未能读取消息设置');
      setSettings(data);setVersion(v=>v+1);setSaved(Boolean(patch));
    }catch(e){setError(errorText(e));}
    finally{setBusy(false);}
  }
  function submit(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!settings||busy)return;
    const values=new FormData(event.currentTarget),patch:Partial<MailSettings>={};
    for(const [key] of deliveryFields){
      const value=Number(values.get(key));
      if(value!==settings[key])patch[key]=value;
    }
    if(values.has('autoRead')!==settings.autoRead)patch.autoRead=!settings.autoRead;
    if(Object.keys(patch).length)void request(patch);
    else setSaved(true);
  }
  return <details style={{padding:'6px 0'}} onToggle={e=>{if(e.currentTarget.open&&!settings)void request();}}>
    <summary style={{cursor:'pointer',fontWeight:600}}>消息设置</summary>
    {settings?<form key={version} onSubmit={submit} onInput={()=>setSaved(false)}>
      <p style={styles.note}>告知消息攒够条数后，在会话空闲时合并唤醒。提问和有效回复不受条数限制。</p>
      {deliveryFields.map(([key,label,min,max])=><label key={key} style={{display:'flex',alignItems:'center',gap:6}}>
        <span style={{flex:'1 1 auto'}}>{label}</span>
        <input name={key} type="number" required min={min} max={max} defaultValue={settings[key]} disabled={busy} style={{...styles.input,width:76}}/>
      </label>)}
      <label style={{display:'block',padding:'6px 0'}}><input name="autoRead" type="checkbox" defaultChecked={settings.autoRead} disabled={busy}/> 自动标记告知和回复已读</label>
      <button type="submit" style={styles.smallButton} disabled={busy}>{busy?'保存中…':'保存'}</button>
      {saved?<span role="status" style={styles.note}> 已保存</span>:null}
    </form>:busy?<p role="status" style={styles.note}>正在读取…</p>:null}
    {error?<p style={styles.error} role="alert">{error} {!settings?<button style={styles.smallButton} onClick={()=>void request()}>重试</button>:null}</p>:null}
  </details>;
}
