import { bridge, workspacePathKey, str, fail, ok } from './bridge.ts'
import { unwrapArgs } from './actions.ts'
import { FrameQueue } from './session-state.ts'

export async function resolveWorkspaceProject(projectPath: string): Promise<{ id: string; path: string } | null> {
  try {
    const data = await bridge().api('GET', '/api/projects')
    const projects = Array.isArray(data?.projects) ? data.projects : []
    const wanted = workspacePathKey(projectPath)
    const found = projects.find((p: any) => p?.id && p?.path && workspacePathKey(p.path) === wanted)
    return found ? { id: String(found.id), path: String(found.path) } : null
  } catch { return null }
}

export class TerminalBackend {
  private registry = new Map<string,{gatewaySessionId:string;info:any;alive:boolean}>()
  private queues = new Map<string,Set<FrameQueue<any>>>()

  constructor(private readonly scopedCwd: (sessionId: string) => Promise<string|null>) {}

  output(event: any) {
    const queues = this.queues.get(String(event.commandId || ''))
    if (queues) for (const queue of queues) queue.push({kind:'output',event})
  }

  private terminalShells(): any[] {
    const platform = typeof navigator !== 'undefined' ? String(navigator.platform || '') : ''
    if (/win/i.test(platform)) {
      return [{ path: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', 'Remove-Module PSReadLine -ErrorAction SilentlyContinue'], name: 'PowerShell' }]
    }
    return [{ path: 'sh', args: [], name: 'sh' }]
  }

  async call(endpoint: string, args: any): Promise<any | undefined> {
    const sessionId = str(args?.sessionId || args?.workspaceFileScopeId || args?.[0] || '')
    const options = (args?.options && typeof args.options === 'object' ? args.options : (args?.[1] && typeof args[1] === 'object' ? args[1] : args)) || {}
    const terminalId = str(args?.terminalId || options?.id || (typeof args?.[1] === 'string' ? args[1] : ''))
    if (endpoint === 'terminal/environment' || endpoint === 'terminal/shells' || endpoint === 'terminal/list' || endpoint === 'terminal/create' || endpoint === 'terminal/close' || endpoint === 'terminal/rename' || endpoint === 'terminal/retain') {
      if (!sessionId) return fail('会话编号无效', 'gateway/bad-request')
      const cwd = await this.scopedCwd(sessionId)
      if (cwd === null) return fail('会话不在当前范围内', 'session/out-of-scope')
      if (endpoint === 'terminal/environment') {
        return ok({ cwd, maxInputBytes: 20000, maxBufferedBytes: 1048576, maxCols: 240, maxRows: 80, scrollback: 1000 })
      }
      if (endpoint === 'terminal/shells') return ok(this.terminalShells())
      const key = `${sessionId}\u0000${terminalId}`
      if (endpoint === 'terminal/list') {
        return ok([...this.registry.entries()].filter(([k]) => k.startsWith(sessionId + '\u0000')).map(([, entry]) => entry.info))
      }
      if (endpoint === 'terminal/create') {
        const clientId = str(options?.id || terminalId)
        if (!clientId) return fail('终端编号无效', 'gateway/bad-request')
        const existing = this.registry.get(`${sessionId}\u0000${clientId}`)
        if (existing) return ok(existing.info)
        const shells = this.terminalShells()
        const shell = str(options?.shellPath || '')
        const shellInfo = shell ? shells.find((s: any) => s.path === shell) : shells[0]
        if (!shellInfo) return fail('不支持的 Shell', 'terminal/unavailable')
        if (!cwd) return fail('当前会话没有工作目录', 'terminal/unavailable')
        const project = await resolveWorkspaceProject(cwd)
        if (!project) return fail('当前会话项目不在网关授权目录中', 'terminal/unavailable')
        const cols = Math.min(240, Math.max(20, Math.round(Number(options?.cols)) || 80))
        const rows = Math.min(80, Math.max(5, Math.round(Number(options?.rows)) || 24))
        let data: any
        try {
          data = await bridge().api('POST', `/api/projects/${encodeURIComponent(project.id)}/terminal/session`, { cols, rows })
        } catch (error: any) { return fail(str(error?.message || error), 'terminal/unavailable') }
        const gatewaySessionId = str(data?.sessionId || '')
        if (!gatewaySessionId) return fail('网关未返回终端会话编号', 'terminal/unavailable')
        const info = {
          id: clientId,
          title: shellInfo.name,
          shell: shellInfo,
          cwd: str(data?.cwd || cwd),
          cols: Number(data?.cols) || cols,
          rows: Number(data?.rows) || rows,
          state: 'running',
          exitCode: null,
        }
        this.registry.set(`${sessionId}\u0000${clientId}`, { gatewaySessionId, info, alive: true })
        return ok(info)
      }
      const entry = terminalId ? this.registry.get(key) : undefined
      if (endpoint === 'terminal/close') {
        if (entry) {
          try { await bridge().api('POST', `/api/terminal/sessions/${encodeURIComponent(entry.gatewaySessionId)}/stop`, {}) }
          catch (error: any) { return fail(str(error?.message || error), 'terminal/unavailable') }
          this.registry.delete(key)
        }
        return ok(undefined)
      }
      if (!entry) return fail('终端不存在或已结束', 'terminal/unavailable')
      if (endpoint === 'terminal/rename') {
        const title = str(args?.title || options?.title || '').trim()
        if (!title) return fail('终端标题无效', 'gateway/bad-request')
        entry.info = { ...entry.info, title }
        return ok(undefined)
      }
      if (endpoint === 'terminal/retain') return ok({ type: 'retained' })
    }
    return undefined
  }

  async *attach(payload: any, signal: AbortSignal, uplink: any): AsyncGenerator<any> {
    const targs: any = unwrapArgs(payload)
    const sessionId = str(targs?.sessionId || targs?.[0] || '')
    const terminalId = str(targs?.terminalId || targs?.id || (typeof targs?.[1] === 'string' ? targs[1] : ''))
    if (!sessionId || await this.scopedCwd(sessionId) === null) throw Object.assign(new Error('terminal/unavailable'), { code: 'terminal/unavailable' })
    const entry = terminalId ? this.registry.get(`${sessionId}\u0000${terminalId}`) : undefined
    if (!entry) throw Object.assign(new Error('terminal/unavailable'), { code: 'terminal/unavailable' })
    const gwId = entry.gatewaySessionId
    const queue = new FrameQueue<any>()
    let queues = this.queues.get(gwId)
    if (!queues) { queues = new Set(); this.queues.set(gwId, queues) }
    queues.add(queue)
    const uplinkTask = (async () => {
      if (!uplink || typeof uplink.next !== 'function') return
      try {
        for (;;) {
          const next = await uplink.next()
          if (next.done) break
          queue.push({ kind: 'input', cmd: next.value })
        }
      } catch { /* uplink closed by carrier */ }
    })()
    try {
      let screen = ''
      let cutoff = ''
      try {
        const hist = await bridge().api('GET', '/api/terminal/history?limit=1000')
        const events = (Array.isArray(hist?.events) ? hist.events : []).filter((e: any) => String(e?.commandId || '') === gwId)
        screen = events.map((e: any) => String(e?.text || '')).join('')
        if (screen.length > 262144) screen = screen.slice(-262144)
        cutoff = String(events.at(-1)?.createdAt || '')
      } catch { /* snapshot stays empty; live output still streams */ }
      let seq = 0
      yield { type: 'snapshot', sequence: seq, screen, info: entry.info, writable: entry.alive, inputWindow: { maxBytes: 65536, frameOverheadBytes: 64 } }
      for await (const item of queue.iterate(signal)) {
        if (item.kind === 'input') {
          const cmd = item.cmd || {}
          let accepted = true
          try {
            if (cmd.type === 'write') await bridge().api('POST', `/api/terminal/sessions/${encodeURIComponent(gwId)}/input`, { text: String(cmd.data || ''), appendNewline: false })
            else if (cmd.type === 'resize') {
              const resized: any = await bridge().api('POST', `/api/terminal/sessions/${encodeURIComponent(gwId)}/resize`, { cols: cmd.cols, rows: cmd.rows })
              entry.info = { ...entry.info, cols: Number(resized?.cols) || Number(cmd.cols) || entry.info.cols, rows: Number(resized?.rows) || Number(cmd.rows) || entry.info.rows }
            }
            else accepted = false
          } catch { accepted = false }
          yield { type: 'ack', sequence: Number(cmd.sequence) || 0, ...(accepted ? {} : { refusal: true }) }
          continue
        }
        const ev = item.event || {}
        if (cutoff && String(ev.createdAt || '') <= cutoff) continue
        yield { type: 'output', sequence: ++seq, data: String(ev.text || '') }
        if (ev.status && ev.status !== 'running') {
          entry.alive = false
          entry.info = { ...entry.info, state: 'exited', exitCode: null }
          yield { type: 'state', info: entry.info, writable: false }
          break
        }
      }
    } finally {
      queues.delete(queue)
      if (!queues.size) this.queues.delete(gwId)
      try { uplink?.close?.() } catch { /* already closed */ }
      void uplinkTask.catch(() => {})
    }
  }
}
