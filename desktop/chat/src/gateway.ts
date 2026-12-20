/**
 * Gateway bridge + event adaptation for the desktop DSH chat.
 * The renderer never sees the gateway token: the Electron main process holds
 * it (server.json, same resolution as health.js), issues a short ws ticket
 * over IPC, and proxies allowlisted GETs. WS commands are the console's own
 * explicit operations only: thread.focus, turn.start, turn.interrupt.
 */
import { classifyTool, deriveSummary } from '../vendor/chat-model.ts'
import type { ToolNodeView } from './ToolRowView.tsx'

export type ChatBridge = {
  ticket: () => Promise<{ ticket: string; port: number; secure: boolean }>
  api: (method: string, path: string) => Promise<any>
}
declare global { interface Window { dshChat?: ChatBridge } }

export function bridge(): ChatBridge {
  if (!window.dshChat) throw new Error('请在 Codex Control 桌面壳内打开聊天页（缺少 dshChat 桥）')
  return window.dshChat
}

let requestSeq = 0
export const requestId = () => `dsh-${Date.now()}-${++requestSeq}-${Math.random().toString(36).slice(2, 8)}`

export class GatewaySocket {
  ws: WebSocket | null = null
  private pendingFocus = new Map<string, (ok: boolean) => void>()
  onEvent: ((event: any) => void) | null = null
  onState: ((state: 'connecting' | 'connected' | 'disconnected') => void) | null = null

  async connect(streamThreadId: string): Promise<void> {
    this.onState?.('connecting')
    const { ticket, port, secure } = await bridge().ticket()
    const url = new URL('/ws', `${secure ? 'wss' : 'ws'}://127.0.0.1:${port}`)
    if (ticket) url.searchParams.set('ticket', ticket)
    url.searchParams.set('device', 'Desktop Chat (DSH)')
    if (streamThreadId) url.searchParams.set('streamThread', streamThreadId)
    const ws = new WebSocket(url)
    this.ws = ws
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('实时连接超时')), 10000)
      ws.onopen = () => { /* wait for connected event below */ }
      ws.onmessage = (message) => {
        let event: any
        try { event = JSON.parse(String(message.data)) } catch { return }
        if (event.type === 'connected') {
          clearTimeout(timer)
          this.onState?.('connected')
          resolve()
          return
        }
        if (event.type === 'thread.focused') {
          const done = this.pendingFocus.get(event.requestId)
          if (done) { this.pendingFocus.delete(event.requestId); done(true) }
          return
        }
        this.onEvent?.(event)
      }
      ws.onerror = () => { clearTimeout(timer); reject(new Error('实时连接失败')) }
      ws.onclose = () => {
        clearTimeout(timer)
        if (this.ws === ws) this.ws = null
        this.onState?.('disconnected')
      }
    })
  }

  focus(threadId: string): Promise<boolean> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || !threadId) return Promise.resolve(false)
    const id = requestId()
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pendingFocus.delete(id); resolve(false) }, 5000)
      this.pendingFocus.set(id, (ok) => { clearTimeout(timer); resolve(ok) })
      try { ws.send(JSON.stringify({ type: 'thread.focus', threadId, requestId: id })) }
      catch { this.pendingFocus.delete(id); clearTimeout(timer); resolve(false) }
    })
  }

  send(command: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('实时连接未建立')
    this.ws.send(JSON.stringify(command))
  }

  close(): void { try { this.ws?.close() } catch {} this.ws = null }
}

export type ProcNode =
  | { kind: 'reasoning'; text: string; running: boolean }
  | { kind: 'tool'; tool: ToolNodeView }
  | { kind: 'commentary'; text: string }
  | { kind: 'notice'; text: string; activity: string }

export type Segment =
  | { type: 'group'; nodes: ProcNode[] }
  | { type: 'text'; text: string }
  | { type: 'error'; message: string; code?: string }

export type TurnView = {
  id: string
  userText: string
  userTime?: number
  segments: Segment[]
  startedAt?: number
  endedAt?: number
  endReason?: string
  open: boolean
  toolCallCount: number
}

const timeOf = (event: any): number | undefined => {
  const raw = event.createdAt ?? event.time ?? event.timestamp
  if (typeof raw === 'number') return raw < 1e11 ? raw * 1000 : raw
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN
  return Number.isFinite(parsed) ? parsed : undefined
}
const str = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : String(value)

/**
 * Fold gateway thread events into turn views for the DSH-style flow:
 * user row, collapsed process groups (reasoning + tools + commentary),
 * final assistant text, terminal notices. Tool input/output merge by
 * item/call id exactly like the web console's grouping.
 */
export function adaptEvents(events: readonly any[]): TurnView[] {
  const turns: TurnView[] = []
  let current: (TurnView & { tools: Map<string, ToolNodeView>; textByItem: Map<string, string> }) | null = null
  const newTurn = (userText: string, userTime?: number): TurnView & { tools: Map<string, ToolNodeView>; textByItem: Map<string, string> } => {
    const turn = { id: `turn-${turns.length}`, userText, userTime, segments: [], open: true, toolCallCount: 0, tools: new Map(), textByItem: new Map() }
    turns.push(turn)
    return turn
  }
  const group = (turn: ReturnType<typeof newTurn>): Extract<Segment, { type: 'group' }> => {
    const last = turn.segments[turn.segments.length - 1]
    if (last?.type === 'group') return last
    const created: Extract<Segment, { type: 'group' }> = { type: 'group', nodes: [] }
    turn.segments.push(created)
    return created
  }
  const textSegment = (turn: ReturnType<typeof newTurn>): Extract<Segment, { type: 'text' }> => {
    const last = turn.segments[turn.segments.length - 1]
    if (last?.type === 'text') return last
    const created: Extract<Segment, { type: 'text' }> = { type: 'text', text: '' }
    turn.segments.push(created)
    return created
  }
  const argsText = (value: unknown): string => {
    if (value == null) return ''
    if (typeof value === 'string') return value
    try { return JSON.stringify(value) } catch { return String(value) }
  }
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const type = String(event.type || '')
    if (type === 'user.message') {
      current = newTurn(str(event.text ?? event.content), timeOf(event))
      continue
    }
    if (!current) current = newTurn('', timeOf(event))
    if (type === 'turn.started') {
      current.id = String(event.turnId || current.id)
      current.startedAt = timeOf(event) ?? current.startedAt
      current.open = true
      continue
    }
    if (type === 'turn.completed') {
      current.endedAt = timeOf(event) ?? Date.now()
      current.endReason = str(event.status || event.reason || 'completed')
      current.open = false
      for (const seg of current.segments) if (seg.type === 'group') for (const node of seg.nodes) {
        if (node.kind === 'reasoning') node.running = false
        if (node.kind === 'tool' && node.tool.status === 'running') node.tool.status = 'ok'
      }
      continue
    }
    if (type === 'reasoning.summary' || type === 'reasoning.delta' || type === 'reasoning.text') {
      const text = str(event.text ?? event.detail ?? event.content)
      if (!text) continue
      const nodes = group(current).nodes
      const last = nodes[nodes.length - 1]
      if (last?.kind === 'reasoning') last.text += (last.text && !last.text.endsWith('\n') ? '\n' : '') + text
      else nodes.push({ kind: 'reasoning', text, running: current.open })
      continue
    }
    if (type === 'tool.started' || type === 'tool.output' || type === 'tool.completed') {
      const id = str(event.itemId || event.callId || event.id || `${event.toolName || 'tool'}-${current.tools.size}`)
      let tool = current.tools.get(id)
      if (!tool) {
        tool = { id, name: str(event.toolName || event.name || 'tool'), argsText: '', outputText: '', status: 'running' }
        current.tools.set(id, tool)
        group(current).nodes.push({ kind: 'tool', tool })
        current.toolCallCount++
      }
      if (type === 'tool.started') tool.argsText = argsText(event.input ?? event.args ?? event.arguments) || tool.argsText
      if (type === 'tool.output') tool.outputText += str(event.output ?? event.text ?? event.delta)
      if (type === 'tool.completed') {
        const failed = event.status === 'failed' || event.error || (typeof event.exitCode === 'number' && event.exitCode !== 0)
        tool.status = failed ? 'error' : 'ok'
        const out = str(event.output ?? event.outputText ?? event.result)
        if (out) tool.outputText = out
        if (typeof event.durationMs === 'number') tool.durationMs = event.durationMs
      }
      continue
    }
    if (type === 'message.delta') {
      const text = str(event.text ?? event.delta ?? '')
      if (event.phase === 'commentary') {
        if (text) group(current).nodes.push({ kind: 'commentary', text })
        continue
      }
      if (!text && !event.textComplete) continue
      const seg = textSegment(current)
      const key = str(event.itemId || current.id)
      if (event.textComplete || event.textSnapshot) {
        const previous = current.textByItem.get(key) || ''
        if (seg.text.endsWith(previous) && previous) seg.text = seg.text.slice(0, -previous.length) + text
        else seg.text += text
        current.textByItem.set(key, text)
      } else {
        seg.text += text
        current.textByItem.set(key, (current.textByItem.get(key) || '') + text)
      }
      continue
    }
    if (type === 'plan.updated') {
      const text = str(event.text) || (Array.isArray(event.steps) ? `${event.steps.length} 个计划步骤` : '')
      if (text) group(current).nodes.push({ kind: 'notice', text, activity: 'plan' })
      continue
    }
    if (type === 'approval.requested') {
      group(current).nodes.push({ kind: 'notice', text: str(event.text || event.message || '等待审批'), activity: 'questions' })
      continue
    }
    if (type === 'context.compaction') {
      group(current).nodes.push({ kind: 'notice', text: str(event.text || '上下文已压缩'), activity: 'context' })
      continue
    }
    if (type === 'error') {
      current.segments.push({ type: 'error', message: str(event.message || event.text || '执行失败'), code: event.code ? String(event.code) : undefined })
      continue
    }
  }
  return turns.map(({ tools: _tools, textByItem: _textByItem, ...turn }) => turn)
}

const ACTIVITY_BY_TOOL: Record<string, string> = {
  read: 'read', read_image: 'read', web_fetch: 'webFetch', grep: 'search', glob: 'search', web_search: 'webSearch',
  write: 'write', edit: 'edit', apply_patch: 'edit', bash: 'commands', pwsh: 'commands', run_code: 'code',
}

export function toolActivityKind(name: string): string {
  return ACTIVITY_BY_TOOL[name] || 'tools'
}

export function groupSummary(nodes: ProcNode[], closed: boolean): {
  counts: { kind: string }[]
  running?: string
  runningDetail?: string
  preparing?: boolean
} {
  const counts = new Map<string, number>()
  let running: string | undefined
  let runningDetail = ''
  for (const node of nodes) {
    if (node.kind === 'reasoning') {
      if (node.running) { running = 'thinking'; runningDetail = node.text.split('\n')[0] }
      continue
    }
    if (node.kind === 'tool') {
      const kind = toolActivityKind(node.tool.name)
      counts.set(kind, (counts.get(kind) || 0) + 1)
      if (node.tool.status === 'running' || node.tool.status === 'preparing') {
        running = kind
        runningDetail = deriveSummary(classifyTool(node.tool.name), node.tool.argsText)
      }
      continue
    }
    if (node.kind === 'notice') counts.set(node.activity, (counts.get(node.activity) || 0) + 1)
    if (node.kind === 'commentary' && !closed) { running = running || 'thinking' }
  }
  if (counts.size === 0) counts.set('thinking', 1)
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([kind]) => ({ kind }))
  return { counts: sorted, ...(running ? { running, runningDetail } : {}), preparing: false }
}
