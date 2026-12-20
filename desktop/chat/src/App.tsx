/**
 * Desktop chat container (our code): project/thread sidebar, DSH-component
 * message flow, composer. Sends go through the gateway WS as explicit
 * turn.start / thread.start / turn.interrupt commands only; history and
 * thread lists come through the main-process allowlisted bridge.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReasoningRow } from '../vendor/chat/ReasoningRow.tsx'
import { AssistantMarkdown } from '../vendor/chat/AssistantMarkdown.tsx'
import { UserMessageNodeView, PendingSubmissionBubble, TurnErrorNodeView } from '../vendor/chat/MessageItem.tsx'
import { UserContent } from '../vendor/chat/UserContent.tsx'
import { TurnProcessNodeView } from '../vendor/chat/TurnProcessNodeView.tsx'
import { GroupSeat } from './GroupSeat.tsx'
import { ToolRowView } from './ToolRowView.tsx'
import { MarkdownText, StateDot } from './primitives.tsx'
import { GatewaySocket, adaptEvents, bridge, groupSummary, requestId, type Segment, type TurnView } from './gateway.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string
const DICT: Record<string, string> = {
  'message.think': '思考', 'row.running': '正在思考',
  'message.stepProcess.done.thinking': '思考', 'message.stepProcess.done.read': '读取文件',
  'message.stepProcess.done.readImage': '读取图片', 'message.stepProcess.done.search': '搜索',
  'message.stepProcess.done.edit': '编辑文件', 'message.stepProcess.done.write': '写入文件',
  'message.stepProcess.done.commands': '运行命令', 'message.stepProcess.done.code': '运行代码',
  'message.stepProcess.done.webSearch': '搜索网页', 'message.stepProcess.done.webFetch': '获取网页',
  'message.stepProcess.done.subagents': '子代理', 'message.stepProcess.done.plan': '处理计划',
  'message.stepProcess.done.questions': '等待你确认', 'message.stepProcess.done.tools': '调用工具',
  'message.stepProcess.done.context': '处理上下文',
  'message.stepProcess.thinking': '正在思考…', 'message.stepProcess.read': '正在读取文件…',
  'message.stepProcess.readImage': '正在读取图片…', 'message.stepProcess.search': '正在搜索…',
  'message.stepProcess.edit': '正在编辑文件…', 'message.stepProcess.write': '正在写入文件…',
  'message.stepProcess.commands': '正在运行命令…', 'message.stepProcess.code': '正在运行代码…',
  'message.stepProcess.webSearch': '正在搜索网页…', 'message.stepProcess.webFetch': '正在获取网页…',
  'message.stepProcess.subagents': '子代理执行中…', 'message.stepProcess.plan': '正在处理计划…',
  'message.stepProcess.questions': '等待你确认…', 'message.stepProcess.tools': '正在调用工具…',
  'message.stepProcess.context': '正在处理上下文…',
  'message.stepProcess.prepare.tools': '正在准备工具…',
  'message.stepProcess.joinTwo': '{first}和{second}', 'message.stepProcess.comma': '，',
  'message.stepProcess.more': '等', 'message.stepProcess.sharedPrefix': '',
  'message.turnProcess.separator': ' · ', 'message.turnProcess.worked': '已处理',
  'message.turnProcess.took': '用时 ', 'message.turnProcess.failed': '失败',
  'message.stopped': '已停止', 'message.turnError': '回合出错', 'message.taskStopped': '任务已停止',
  'message.maxTokens': '已达输出上限', 'message.maxTokens.hint': '本轮在输出上限处结束。',
  'message.unknownSurface': '未知内容', 'message.unknownBlock': '未知内容块',
  'message.extraBlock': '附加内容', 'json.truncated': '已截断（原始共 {total} 字符）',
  'message.referenceSummary': '引用：{labels}', 'message.referenceSeparator': '、',
  'message.toolsAdded': '新增工具：{names}', 'message.toolsRemoved': '移除工具：{names}',
  'message.toolsUpdated': '工具已更新', 'message.toolsChanged': '工具变更 +{added} −{removed}',
  'message.toolsAddedCount': '新增 {count} 个工具', 'message.toolsRemovedCount': '移除 {count} 个工具',
  'message.toolAdded': '新增工具 {name}', 'message.toolRemoved': '移除工具 {name}',
  'message.contextRecall': '回忆上下文', 'message.contextInjection': '注入上下文',
  'message.branch': '从此处分支', 'message.branchUnavailable': '暂不可分支',
  'copied': '已复制', 'copy': '复制',
  'duration.hourUnit': ' 小时', 'duration.minuteUnit': ' 分', 'duration.secondUnit': ' 秒',
  'clock.md': '{m}月{d}日', 'clock.ymd': '{y}年{m}月{d}日',
  'number.thousand': '千', 'number.million': 'M', 'number.billion': 'B',
  'message.retry.active': '重试中', 'message.retry.cancelled': '重试已取消',
  'message.retry.started': '已开始重试', 'message.retry.scheduled': '已排队重试',
  'message.retry.status': '模型重试', 'message.retry.delay': '等待',
}
export const t: Translate = (key, params) => {
  let text = DICT[key] ?? key
  if (params) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const POLICY = { settledReasoningPreview: true, liveProcessDetail: true, foldCompletedTurns: false, stepGrouping: 'collapsed', collapseTiming: 'next-input' }
const usePresentation = (selector: (policy: typeof POLICY) => unknown) => selector(POLICY)
function useDisclosureHook() {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => setExpanded(v => !v), [])
  return { expanded, toggle, setExpanded }
}
const noopRef = (_active: boolean, _cb: () => void) => (_el: HTMLElement | null) => {}

const renderSlot = (name: string, payload: any) => {
  if (name === 'conversation.chat.reasoning.body') return <MarkdownText text={payload.text} />
  if (name === 'conversation.chat.message.images') {
    return (payload.images || []).map((image: any, index: number) => {
      const url = image?.attachment?.preview?.url || image?.attachment?.url
      return url ? <img key={index} src={url} alt="" className="dsh-att-img" /> : null
    })
  }
  return null
}
const renderFactorySlot = (name: string, payload: any) => {
  if (name === 'conversation.chat.user.content') {
    return <UserContent {...payload} renderSlot={renderSlot} renderFactorySlot={renderFactorySlot} t={t} />
  }
  if (name === 'conversation.user.text') return <span className="dsh-user-text">{payload.text}</span>
  return null
}

function SegmentView({ segment, turnOpen, open, onToggleGroup }: {
  segment: Segment
  turnOpen: boolean
  open: boolean
  onToggleGroup: () => void
}) {
  if (segment.type === 'error') {
    return <TurnErrorNodeView node={{ kind: 'turn-error', data: { message: segment.message, code: segment.code } } as any} t={t} />
  }
  if (segment.type === 'text') {
    return (
      <AssistantMarkdown
        blocks={[{ kind: 'text', text: segment.text } as any]}
        streaming={turnOpen}
        useDisclosure={useDisclosureHook}
        usePresentation={usePresentation as never}
        useGroupAction={noopRef as never}
        renderSlot={renderSlot as never}
        loadImage={undefined}
        t={t}
      />
    )
  }
  const closed = !turnOpen
  return (
    <GroupSeat data={{ closed, summary: groupSummary(segment.nodes, closed) }} open={open} onToggle={onToggleGroup} t={t}>
      {segment.nodes.map((node, index) => {
        if (node.kind === 'reasoning') {
          return <ReasoningRow key={index} text={node.text} running={node.running} usePresentation={usePresentation as never} useDisclosure={useDisclosureHook} renderSlot={renderSlot as never} t={t} />
        }
        if (node.kind === 'tool') return <ToolRowView key={node.tool.id} node={node.tool} />
        if (node.kind === 'commentary') return <div key={index} className="dsh-commentary"><MarkdownText text={node.text} /></div>
        return <div key={index} className="dsh-notice">{node.text}</div>
      })}
    </GroupSeat>
  )
}

const TurnViewRow = memo(function TurnViewRow({ turn, collapsed, onToggleTurn }: { turn: TurnView; collapsed: boolean; onToggleTurn: () => void }) {
  const hasProcess = turn.segments.some(seg => seg.type === 'group')
  const processOpen = !collapsed
  return (
    <div className="dsh-turn">
      {turn.userText && (
        <UserMessageNodeView
          node={{ kind: 'user', data: { content: [{ type: 'text', text: turn.userText }], time: turn.userTime, source: null } } as any}
          renderFactorySlot={renderFactorySlot as never}
          renderSlotChain={(() => null) as never}
          loadImage={undefined}
          t={t}
        />
      )}
      {!turn.open && hasProcess && (
        <TurnProcessNodeView
          node={{
            kind: 'turn-process',
            location: { kind: 'turn', turn: { status: 'closed', start: turn.startedAt ? { time: turn.startedAt } : undefined, end: turn.endedAt ? { time: turn.endedAt, data: { reason: { kind: turn.endReason || 'completed' } } } : undefined } },
            data: { turn: turn.id, messageCount: turn.segments.filter(s => s.type === 'text').length, toolCallCount: turn.toolCallCount, subagentCount: 0 },
          } as any}
          turnProcess={{ foldable: hasProcess, open: processOpen, hasContent: hasProcess, setOpen: (open: boolean) => { if (open === collapsed) onToggleTurn() } } as any}
          t={t}
        />
      )}
      {turn.segments.map((segment, index) =>
        segment.type === 'group' && collapsed && !turn.open
          ? null
          : <SegmentView key={index} segment={segment} turnOpen={turn.open} open={processOpen} onToggleGroup={onToggleTurn} />,
      )}
    </div>
  )
})

type ThreadRow = { id: string; title?: string; status?: string; projectPath?: string; projectId?: string; updatedAt?: string }

export function App() {
  const [threads, setThreads] = useState<ThreadRow[]>([])
  const [projects, setProjects] = useState<{ id?: string; path: string; name?: string }[]>([])
  const [models, setModels] = useState<{ model: string; label?: string }[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [turns, setTurns] = useState<TurnView[]>([])
  const [draft, setDraft] = useState('')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [permission, setPermission] = useState('full')
  const [conn, setConn] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
  const [error, setError] = useState('')
  const [echo, setEcho] = useState<{ requestId: string; text: string } | null>(null)
  const [collapsedTurns, setCollapsedTurns] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const socketRef = useRef<GatewaySocket | null>(null)
  const eventsRef = useRef<any[]>([])
  const selectedRef = useRef('')
  const pendingNewRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  const loadThreads = useCallback(async () => {
    try {
      const data = await bridge().api('GET', '/api/threads?limit=100')
      setThreads(Array.isArray(data?.threads) ? data.threads : [])
    } catch (e: any) { setError(e?.message || '读取会话列表失败') }
  }, [])

  const openThread = useCallback(async (threadId: string) => {
    if (!threadId) return
    selectedRef.current = threadId
    setSelectedId(threadId)
    setEcho(null)
    try {
      const data = await bridge().api('GET', `/api/threads/${encodeURIComponent(threadId)}/events?turns=20`)
      eventsRef.current = Array.isArray(data?.events) ? data.events : []
      setTurns(adaptEvents(eventsRef.current))
    } catch (e: any) { setError(e?.message || '读取会话历史失败') }
    await socketRef.current?.focus(threadId).catch(() => false)
  }, [])

  useEffect(() => {
    let cancelled = false
    const socket = new GatewaySocket()
    socketRef.current = socket
    socket.onState = (state) => { if (!cancelled) setConn(state) }
    socket.onEvent = (event) => {
      if (cancelled) return
      if (event.type === 'thread.started' && pendingNewRef.current && event.threadId) {
        pendingNewRef.current = false
        void loadThreads()
        void openThread(String(event.threadId))
        return
      }
      if (event.threadId && event.threadId !== selectedRef.current) {
        void loadThreads()
        return
      }
      const id = event.eventId
      if (id && eventsRef.current.some(row => row.eventId === id)) return
      eventsRef.current = [...eventsRef.current, event]
      setTurns(adaptEvents(eventsRef.current))
    }
    ;(async () => {
      try {
        const [modelsData, projectsData] = await Promise.allSettled([
          bridge().api('GET', '/api/models?agents=all&partial=1'),
          bridge().api('GET', '/api/projects'),
        ])
        if (cancelled) return
        if (modelsData.status === 'fulfilled') {
          const list = (modelsData.value?.models || []).filter((m: any) => m?.model && !m.disabled)
          setModels(list)
          setModel((current) => current || list[0]?.model || '')
        }
        if (projectsData.status === 'fulfilled') setProjects(projectsData.value?.projects || [])
      } catch {}
      await loadThreads()
      try { await socket.connect(selectedRef.current) } catch (e: any) { if (!cancelled) setError(e?.message || '连接失败') }
    })()
    return () => { cancelled = true; socket.close() }
  }, [loadThreads, openThread])

  useEffect(() => {
    if (echo && turns.some(turn => turn.userText === echo.text)) setEcho(null)
  }, [echo, turns])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [turns, echo])

  const running = turns.length > 0 && turns[turns.length - 1].open
  const selectedThread = threads.find(thread => thread.id === selectedId)

  const send = async () => {
    const text = draft.trim()
    if (!text || !model) { if (!model) setError('没有可用模型，请先在管理控制台检查模型目录'); return }
    const id = requestId()
    try {
      if (selectedId) {
        setEcho({ requestId: id, text })
        socketRef.current?.send({ type: 'turn.start', requestId: id, threadId: selectedId, text, model, ...(effort ? { effort } : {}), permission, images: [], files: [] })
      } else {
        const projectPath = projects[0]?.path || selectedThread?.projectPath || ''
        if (!projectPath) { setError('请选择项目（暂无项目记录）'); return }
        pendingNewRef.current = true
        setEcho({ requestId: id, text })
        socketRef.current?.send({ type: 'thread.start', requestId: id, projectPath, model, ...(effort ? { effort } : {}), permission, initialText: text, images: [], files: [] })
      }
      setDraft('')
      setError('')
    } catch (e: any) { setError(e?.message || '发送失败'); setEcho(null) }
  }

  const stop = () => {
    if (!selectedId) return
    try { socketRef.current?.send({ type: 'turn.interrupt', threadId: selectedId, requestId: requestId() }) }
    catch (e: any) { setError(e?.message || '停止失败') }
  }

  const grouped = useMemo(() => {
    const byProject = new Map<string, ThreadRow[]>()
    for (const thread of threads) {
      const key = thread.projectPath || projects.find(p => p.id === thread.projectId)?.path || '未分组'
      const rows = byProject.get(key) || []
      rows.push(thread)
      byProject.set(key, rows)
    }
    const needle = query.trim().toLowerCase()
    return [...byProject.entries()].map(([project, rows]) => ({
      project,
      rows: needle ? rows.filter(thread => `${thread.title || ''} ${thread.projectPath || ''}`.toLowerCase().includes(needle)) : rows,
    })).filter(group => group.rows.length > 0)
  }, [threads, projects, query])

  const newChat = () => {
    selectedRef.current = ''
    setSelectedId('')
    setTurns([])
    eventsRef.current = []
    setEcho(null)
  }

  return (
    <div className="dsh-shell">
      <aside className="dsh-sidebar">
        <div className="dsh-brand">
          <strong>Codex Control</strong>
          <span>聊天 · DSH 组件</span>
        </div>
        <button type="button" className="dsh-newchat" onClick={newChat}>新建会话</button>
        <input className="dsh-search" placeholder="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="dsh-thread-list">
          {grouped.map(group => (
            <div key={group.project}>
              <div className="dsh-project-label" title={group.project}>{group.project.split(/[\\/]/).filter(Boolean).at(-1) || group.project}</div>
              {group.rows.map(thread => (
                <button key={thread.id} type="button"
                  className={`dsh-thread-row${thread.id === selectedId ? ' active' : ''}`}
                  onClick={() => void openThread(thread.id)}>
                  <StateDot state={thread.status === 'running' ? 'running' : thread.status} />
                  <span className="dsh-thread-title">{thread.title || '未命名会话'}</span>
                </button>
              ))}
            </div>
          ))}
          {grouped.length === 0 && <div className="dsh-empty">暂无会话</div>}
        </div>
        <div className="dsh-side-foot">
          <span data-conn={conn}>{conn === 'connected' ? '已连接网关' : conn === 'connecting' ? '连接中…' : '未连接'}</span>
          <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('cmc:open-panel', { detail: { kind: 'manage' } }))}>管理控制台</button>
        </div>
        <div className="dsh-attribution">界面组件：DeepSeek Harness（MIT）</div>
      </aside>
      <main className="dsh-main">
        <header className="dsh-head">
          <strong>{selectedThread?.title || (selectedId ? '会话' : '新会话')}</strong>
          <span className="dsh-head-sub">{selectedThread?.projectPath || projects[0]?.path || ''}</span>
        </header>
        <div className="dsh-flow" ref={scrollRef}>
          {turns.map(turn => (
            <TurnViewRow
              key={turn.id + ':' + turn.userTime}
              turn={turn}
              collapsed={collapsedTurns.has(turn.id)}
              onToggleTurn={() => setCollapsedTurns(previous => {
                const next = new Set(previous)
                if (next.has(turn.id)) next.delete(turn.id); else next.add(turn.id)
                return next
              })}
            />
          ))}
          {echo && (
            <PendingSubmissionBubble
              submission={{ requestId: echo.requestId, text: echo.text, time: Date.now(), placement: 'transcript', attachments: [] } as any}
              loadImage={undefined}
              renderFactorySlot={renderFactorySlot as never}
              t={t}
            />
          )}
          {turns.length === 0 && !echo && <div className="dsh-empty">选择左侧会话，或在下方输入开始新会话。</div>}
        </div>
        {error && <div className="dsh-error" role="alert">{error}</div>}
        <form className="dsh-composer" onSubmit={(e) => { e.preventDefault(); void send() }}>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="发送给当前会话…"
            rows={3} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } }} />
          <div className="dsh-composer-row">
            <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="模型">
              {models.length === 0 && <option value="">无可用模型</option>}
              {models.map(m => <option key={m.model} value={m.model}>{m.label || m.model}</option>)}
            </select>
            <select value={permission} onChange={(e) => setPermission(e.target.value)} aria-label="权限">
              <option value="full">完全访问</option>
              <option value="auto">自动审批</option>
            </select>
            {running
              ? <button type="button" className="dsh-stop" onClick={stop}>停止</button>
              : <button type="submit" className="dsh-send" disabled={!draft.trim() || !model}>发送</button>}
          </div>
        </form>
      </main>
    </div>
  )
}
