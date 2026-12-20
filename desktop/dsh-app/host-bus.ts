// The transport and independent plugin bundles share one broker per renderer.
export type PanelKind = 'models' | 'manage' | 'quota' | 'statistics' | 'assistant' | 'coordinate' | 'workflows' | 'huddle'
export type Panel = { kind: PanelKind; tab?: string; workflowId?: string; runId?: string; groupId?: string; sessionId?: string }
type OpenSession = { sessionId: string; harness?: string; parentSessionId?: string; mode?: 'one-shot' | 'continuable' | 'unknown'; remoteMcp?: boolean }
type Ack = { requestId: string; ok: boolean; error?: string; sessionId?: string; harness?: string }
type Request = {
  'cmc:open-session': OpenSession
  'cmc:remote-mcp-open': { sessionId: string; harness: string }
  'cmc:open-file-preview': { path: string; line?: number }
}
type AsyncRequest = Exclude<keyof Request,'cmc:open-file-preview'>
type Events = {
  'cmc:open-panel': Panel
  'cmc:open-settings': { page?: string }
  'cmc:harness-change': { harness: string }
  'cmc:harness': { current: string; rejected?: string; items?: unknown[]; nativeError?: string }
  'cmc:settings-seeded': undefined
  'cmc:native-error': { message: string }
  'cmc:native-interaction': { type: string; [key: string]: unknown }
  'cmc:project-expand': { path: string }
  'cmc:project-more': { path: string; limit: number }
  'cmc:project-page': { path: string; harness: string; limit: number; hasMore: boolean }
  'cmc:subagent-more': { parentSessionId: string }
  'cmc:subagent-page': { parentSessionId: string; hasMore: boolean; loaded: number; total?: number }
  'cmc:tool-detail': { callId: string }
  'cmc:tool-detail-result': { callId: string; name: string; arguments: unknown; output: string; isError: boolean; diffs?: unknown[] }
  'cmc:child-state': { taskId?: string; childId?: string; parentSessionId?: string; state?: string }
} & { [K in keyof Request]: Request[K] & { requestId?: string } }
  & { [K in `${keyof Request}-ack`]: Ack }

type HostEvents = { [K in keyof Events]: CustomEvent<Events[K]> }
declare global {
  interface WindowEventMap extends HostEvents {}
  interface Window { __cmcHost?: HostBus }
}

type PanelHandler = (event: CustomEvent<Panel>) => void
export type InteractionRequest = {
  id: string; threadId: string; title: string; detail: string; approvalType: string; local?: boolean
}
type InteractionEvent =
  | { type: 'reconcile' }
  | (Omit<InteractionRequest, 'id'> & { type: 'approval.requested'; approvalId: string })
  | { type: 'approval.resolved'; approvalId: string; questionReplyId?: string }
  | { type: 'user.message'; questionReplyId: string }
  | { type: 'turn.started' | 'turn.completed' }

class HostBus {
  interactions?: {
    watch(id: string, listener: (event: InteractionEvent) => void): () => void
    pending(id: string): Promise<InteractionRequest[]>
    respond(id: string, request: InteractionRequest, answer: { answers: Record<string, { answers: string[] }> } | { decision?: string }): Promise<unknown>
  }
  sessionTail?: {
    subscribe(id: string, listener: (event: unknown) => void): () => void
    snapshot(id: string): readonly unknown[]
  }

  private seq = 0
  private pending = new Map<string,Promise<Ack|null>>()
  private panels = new Map<PanelKind,Set<PanelHandler>>()

  emit<K extends keyof Events>(name: K, detail: Events[K]) {
    // A navigation listener can claim this individual event before awaiting the view.
    return !window.dispatchEvent(new CustomEvent(name, {detail, cancelable: name === 'cmc:open-session'}))
  }

  private routePanel = (event: CustomEvent<Panel>) => {
    const handlers = this.panels.get(event.detail?.kind)
    if (handlers) for (const handler of [...handlers]) handler(event)
  }

  onPanel(kinds: PanelKind[], handler: PanelHandler) {
    if (!this.panels.size) window.addEventListener('cmc:open-panel', this.routePanel)
    for (const kind of kinds) {
      const group = this.panels.get(kind) ?? new Set<PanelHandler>()
      group.add(handler)
      this.panels.set(kind,group)
    }
    return () => {
      for (const kind of kinds) {
        const group = this.panels.get(kind)
        if (group?.delete(handler) && !group.size) this.panels.delete(kind)
      }
      if (!this.panels.size) window.removeEventListener('cmc:open-panel', this.routePanel)
    }
  }

  requestWithAck(name:'cmc:open-file-preview', payload:Request['cmc:open-file-preview']): Ack|null
  requestWithAck<K extends AsyncRequest>(name:K, payload:Request[K], timeoutMs:number): Promise<Ack|null>
  requestWithAck(name:keyof Request, payload:Request[keyof Request], timeoutMs?:number): Ack|null|Promise<Ack|null> {
    const sync = name === 'cmc:open-file-preview'
    const key = JSON.stringify([name,payload])
    const pending = this.pending.get(key)
    if (pending) return pending
    const requestId = 'cmc-' + Date.now() + '-' + (++this.seq)
    const ackName = `${name}-ack` as const
    let done = false, result: Ack|null = null, timer: ReturnType<typeof setTimeout>|undefined
    let complete: ((ack: Ack|null)=>void)|undefined
    const promise = sync ? undefined : new Promise<Ack|null>(resolve => { complete=resolve })
    if (promise) this.pending.set(key,promise)
    const finish = (ack: Ack|null) => {
      if (done) return
      done = true
      result = ack
      clearTimeout(timer)
      window.removeEventListener(ackName,onAck)
      this.pending.delete(key)
      complete?.(ack)
    }
    const onAck = ({detail}: CustomEvent<Ack>) => {
      if (detail?.requestId !== requestId) return
      if ('sessionId' in payload && detail.sessionId && detail.sessionId !== payload.sessionId) return
      if ('harness' in payload && payload.harness && detail.harness && detail.harness !== payload.harness) return
      finish(detail)
    }
    try {
      window.addEventListener(ackName,onAck)
      if (!sync) timer=setTimeout(()=>finish(null),timeoutMs)
      window.dispatchEvent(new CustomEvent(name,{detail:{...payload,requestId}}))
    } catch { finish(null) }
    // Browser click cancellation must be decided before dispatch returns.
    if (sync) finish(null)
    return promise ?? result
  }
}

export function hostBus(): HostBus {
  return window.__cmcHost ??= new HostBus()
}
