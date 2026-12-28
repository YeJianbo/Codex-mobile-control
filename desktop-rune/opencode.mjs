import { parseArgs } from 'node:util'
import { spawn } from 'node:child_process'
import { antigravityVariants, harnesses, modelDisplayName, modelHarness, modelProviderName, ownsThread, persistedMessageId, sessionId } from './scope.mjs'
import { taskCards } from './task-cards.mjs'
import { nativeCollaboration, nativeId } from './native-collaboration.mjs'
import { nativeService, relay } from './native.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { liveSessions, bodyOf } from './live.mjs'
import { gateway, modelFamily, modelRef } from './gateway.mjs'
import { observeSessions } from './observer.mjs'
import { handlePanel, readSessionContext } from './panel.mjs'

const pdfRenderer = fileURLToPath(new URL('./pdf-preview.mjs', import.meta.url))

const key = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
export { sessionId }

const BUSY = status => status === 'running' || status === 'waiting_approval'
const MESSAGE_TYPES = new Set([
  'agent-switched', 'model-switched', 'location-switched', 'user', 'synthetic', 'system',
  'skill', 'shell', 'assistant', 'compaction', 'idle',
])

function stripExtended(value) {
  const text = String(value ?? '')
  if (/^\\\\\?\\UNC\\/i.test(text)) return '\\\\' + text.slice(8)
  return text.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, '')
}

// Match the gateway's path comparison: extended-length paths, slashes and case
// differences are the same directory. Project ids stay attached to the native
// OpenCode project when one already owns that directory.
const canonical = value => {
  let text = stripExtended(value)
  if (!text) return ''
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\')) text = path.win32.resolve(text)
  else text = path.resolve(text)
  let result = text.replaceAll('\\', '/').toLowerCase()
  if (result.length > 1) result = result.replace(/\/+$/, '')
  return result
}

const timeOf = value => {
  const time = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

function baseName(value) {
  const clean = stripExtended(value).replace(/[\\/]+$/, '')
  return clean.split(/[\\/]/).pop() || clean || 'project'
}

function badRequest(message, status = 400) {
  throw Object.assign(new Error(message), { statusCode: status })
}

function positiveInteger(value, fallback, max) {
  if (value === null || value === undefined || value === '') return fallback
  if (!/^\d+$/.test(String(value))) return null
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) return null
  return number
}

function messageCursor(message, order, direction) {
  return Buffer.from(JSON.stringify({ id: message.id, order, direction })).toString('base64url')
}

function decodeMessageCursor(input) {
  try {
    const value = JSON.parse(Buffer.from(input, 'base64url').toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    if (typeof value.id !== 'string' || !value.id) return null
    if (value.order !== 'asc' && value.order !== 'desc') return null
    if (value.direction !== 'previous' && value.direction !== 'next') return null
    return value
  } catch {
    return null
  }
}

function encodeBridgeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function decodeBridgeCursor(input) {
  try {
    const value = JSON.parse(Buffer.from(input, 'base64url').toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function applySettings(live, row, settings) {
  if (settings) live.select(row, settings)
}

function numberMessages(row, data) {
  const occurrences = new Map()
  for (const item of data) {
    const stamp = Number.isFinite(item?.time?.created) ? item.time.created : 0
    const order = occurrences.get(stamp) ?? 0
    occurrences.set(stamp, order + 1)
    item.id = item[persistedMessageId] ?? 'msg_' + row.info.id.slice(4) + '_' + stamp.toString(16) + '_' + order.toString(16).padStart(5, '0')
  }
  return data
}

// OpenCode paginates messages with a base64url JSON cursor carrying the requested
// order and anchor direction. CMC exposes a turn-based tail, so grow that tail
// until the requested page (or the anchor) is covered, without reading the full
// history for ordinary newest-page requests.
async function historyPage(api, row, query, live) {
  const rawCursor = query.get('cursor')
  if (rawCursor && query.get('order') !== null) badRequest('Cursor cannot be combined with order')
  const order = rawCursor ? undefined : (query.get('order') ?? 'desc')
  if (!rawCursor && order !== 'asc' && order !== 'desc') badRequest('Invalid order')
  const decoded = rawCursor ? decodeMessageCursor(rawCursor) : null
  if (rawCursor && !decoded) badRequest('Invalid cursor')
  const requestedOrder = decoded?.order ?? order ?? 'desc'
  const direction = decoded?.direction ?? 'next'
  const effectiveOrder = direction === 'previous'
    ? (requestedOrder === 'asc' ? 'desc' : 'asc')
    : requestedOrder
  const limit = positiveInteger(query.get('limit'), 50, 200)
  if (limit === null) badRequest('Invalid limit')
  const type = query.has('type') ? query.get('type') : undefined
  if (type !== undefined && !MESSAGE_TYPES.has(type)) badRequest('Invalid message type')

  // The desktop asks for 12 newest messages, then 68 before that anchor.
  let turns = Math.max(6, Math.ceil(limit / 2) + (decoded ? 6 : 0))
  let result, messages
  for (;;) {
    const page = await api.history(row.thread, turns)
    result = page
    const data = numberMessages(row, live.includeRecentReplies(row, Array.isArray(page.data) ? page.data : []))
    messages = type === undefined ? data : data.filter(message => message.type === type)
    const expand = Boolean(page.hasMore) && turns < 2000
    if (decoded) {
      const anchor = messages.findIndex(message => message.id === decoded.id)
      if (anchor < 0) {
        if (expand) {
          turns = Math.min(2000, turns * 2)
          continue
        }
        applySettings(live, row, page.settings)
        return { data: [], cursor: {} }
      }
      if (effectiveOrder === 'asc') break
      if (anchor >= limit || !expand) break
      turns = Math.min(2000, turns * 2)
      continue
    }
    if (requestedOrder === 'asc') {
      if (!expand) break
      turns = Math.min(2000, turns * 2)
      continue
    }
    if (messages.length >= limit || !expand) break
    turns = Math.min(2000, turns * 2)
  }

  applySettings(live, row, result.settings)
  let rows
  if (!decoded) {
    rows = requestedOrder === 'asc'
      ? messages.slice(0, limit)
      : messages.slice(Math.max(0, messages.length - limit)).reverse()
  } else {
    const anchor = messages.findIndex(message => message.id === decoded.id)
    if (anchor < 0) return { data: [], cursor: {} }
    if (effectiveOrder === 'asc') {
      rows = messages.slice(anchor + 1, anchor + 1 + limit)
    } else {
      rows = messages.slice(Math.max(0, anchor - limit), anchor).reverse()
    }
    if (direction === 'previous') rows = rows.reverse()
  }
  const cursor = {}
  if (rows.length) {
    cursor.previous = messageCursor(rows[0], requestedOrder, 'previous')
    cursor.next = messageCursor(rows[rows.length - 1], requestedOrder, 'next')
  }
  return { data: rows, cursor }
}

async function historyMessage(api, row, messageId, live) {
  if (!/^msg_[A-Za-z0-9_-]+$/.test(messageId)) return null
  let turns = 12
  let settings
  for (;;) {
    const page = await api.history(row.thread, turns)
    settings = page.settings ?? settings
    const data = numberMessages(row, live.includeRecentReplies(row, Array.isArray(page.data) ? page.data : []))
    const message = data.find(item => item.id === messageId)
    if (message) {
      applySettings(live, row, settings)
      return message
    }
    if (!page.hasMore || turns >= 2000) break
    turns = Math.min(2000, turns * 2)
  }
  applySettings(live, row, settings)
  return null
}

// Only CMC thread operations use the gateway. Native workspaces stay on OpenCode.
// A window entry keeps one bridge and one stable password. Switching the
// assistant rebinds that bridge in place, so the desktop's own (local) server
// never lists two harnesses at once.
export async function serve(api, initialThread, { desktop } = {}) {
  const cli = desktop ? path.join(path.dirname(desktop), 'opencode-cli.exe') : undefined
  const password = randomBytes(32).toString('base64url')
  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  const remembered = new Map()
  // The native pin document belongs to the window profile, which survives
  // in-place server switches. Keep only opaque root IDs, never titles or text.
  const owners = new Map()
  const ownerFile = desktop && path.join(import.meta.dirname, 'dist', 'profile', api.harness, 'session-owners.json')
  if (ownerFile) {
    try {
      for (const [sid, owner] of Object.entries(JSON.parse(await readFile(ownerFile, 'utf8'))))
        if ((/^ses_cmc[0-9a-f]{24}$/.test(sid) || nativeId(sid)) && harnesses.has(owner)) owners.set(sid, owner)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  async function saveOwners() {
    if (!ownerFile) return
    const tmp = ownerFile + '.' + process.pid
    await writeFile(tmp, JSON.stringify(Object.fromEntries(owners)))
    await rename(tmp, ownerFile)
  }
  const visibilityFile = path.join(import.meta.dirname, 'dist', 'harness-visibility.json')
  async function readHiddenHarnesses() {
    try {
      return new Set(JSON.parse(await readFile(visibilityFile, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return new Set()
    }
  }
  // Native pins can be visible even before their sessions load. Read their
  // IDs once, before Desktop takes its exclusive lock on the profile.
  let nativePins
  if (ownerFile) {
    const dbPath = path.join(path.dirname(ownerFile), 'desktop-stock', 'data', 'rune-opencode', 'opencode.sqlite')
    let db
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      const row = db.prepare("SELECT value FROM state WHERE name='opencode.global.dat' AND key='navigation.pins'").get()
      const items = row ? JSON.parse(row.value).items : []
      nativePins = items.flatMap(item => item.type === 'group' ? item.sessions : [item]).map(pin => pin.sessionId)
    } catch { /* An unavailable profile requires the full ownership filter. */ }
    finally { db?.close() }
  }
  const hiddenSessions = id => [...owners].filter(([, owner]) => owner !== id).map(([sid]) => sid)
  let current = null, closed = false, url = '', queue = Promise.resolve()

  let directBridge, parked, parkTimer
  function releaseParked() {
    clearTimeout(parkTimer)
    parked?.close()
    parked = undefined
  }

  function park(bridge) {
    bridge.disconnect()
    if (bridge === directBridge) return
    releaseParked()
    parked = bridge
    parkTimer = setTimeout(releaseParked, 180000)
    parkTimer.unref()
  }
  const toolToken = randomBytes(32).toString('base64url')
  async function openBridge(scopedApi, thread) {
    const direct = scopedApi.harness === 'opencode'
    if (direct && directBridge) return directBridge
    const native = nativeService(scopedApi.harness, cli, direct ? () => ({
      endpoint: url + '/api/cmc/native-tool', token: toolToken,
    }) : undefined)
    try {
      const bridge = await bind(native, scopedApi, thread, auth, owners)
      if (direct) directBridge = bridge
      return bridge
    } catch (error) {
      native.close()
      throw error
    }
  }

  async function prepareBridge(bridge) {
    try {
      await bridge.ready()
      return bridge
    } catch (error) {
      if (bridge === directBridge) directBridge = undefined
      bridge.close()
      throw error
    }
  }

  // The replacement is ready before the old bridge is dropped. Closing the old
  // bridge only ends local subscriptions; a turn still running in the gateway
  // keeps going and the next visit remembers its session.
  async function switchHarness(id) {
    if (closed) badRequest('OpenCode 窗口已关闭')
    if (id === current.harness) return { id, url, password, initialSessionId: await current.resumeSessionId() }
    remembered.set(current.harness, current.lastThread())
    const wanted = remembered.get(id)
    let next = null
    if (parked?.harness === id) {
      clearTimeout(parkTimer)
      next = parked
      parked = undefined
      try { await next.resume() }
      catch { next.close(); next = null }
    }
    if (!next && wanted) {
      try { next = await openBridge(gateway(id), wanted) } catch { next = null }
    }
    if (!next) next = await openBridge(gateway(id))
    const [, initialSessionId] = await Promise.all([prepareBridge(next), next.resumeSessionId()])
    if (closed) {
      next.close()
      badRequest('OpenCode 窗口已关闭')
    }
    const previous = current
    current = next
    park(previous)
    await saveOwners().catch(error => console.warn('session ownership:', error.message))
    return { id, url, password, initialSessionId, nativePins, hiddenSessions: hiddenSessions(id) }
  }

  function enqueue(task) {
    const result = queue.then(task, task)
    queue = result.then(() => {}, () => {})
    return result
  }

  const sockets = new Set()
  function respond(res, data, code = 200) {
    const body = JSON.stringify(data)
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) })
    res.end(body)
  }
  const pdfWorker = { child: null, seq: 0, pending: new Map(), idleTimer: null }
  function pdfWorkerScheduleIdle() {
    if (pdfWorker.idleTimer) clearTimeout(pdfWorker.idleTimer)
    pdfWorker.idleTimer = setTimeout(() => pdfWorkerStop(), 5 * 60 * 1000)
    pdfWorker.idleTimer.unref?.()
  }
  function pdfWorkerStop() {
    if (pdfWorker.idleTimer) { clearTimeout(pdfWorker.idleTimer); pdfWorker.idleTimer = null }
    const child = pdfWorker.child
    pdfWorker.child = null
    for (const entry of pdfWorker.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('PDF worker stopped'))
    }
    pdfWorker.pending.clear()
    if (child) {
      try { child.stdin.destroy() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
    }
  }
  function pdfWorkerEnsure() {
    const current = pdfWorker.child
    if (current && current.exitCode === null && !current.killed) return current
    if (current) pdfWorker.child = null
    const child = spawn(process.execPath, [pdfRenderer], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
    pdfWorker.child = child
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      buffer += chunk
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (!line.trim()) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        const entry = pdfWorker.pending.get(message.id)
        if (!entry) continue
        pdfWorker.pending.delete(message.id)
        clearTimeout(entry.timer)
        entry.resolve(message)
        if (pdfWorker.pending.size === 0) pdfWorkerScheduleIdle()
      }
    })
    const fail = () => {
      if (pdfWorker.child !== child) return
      pdfWorkerStop()
    }
    child.stdin.on('error', fail)
    child.on('error', fail)
    child.on('exit', fail)
    return child
  }
  function pdfRender(file, page, metadata) {
    return new Promise((resolve, reject) => {
      const child = pdfWorkerEnsure()
      if (pdfWorker.idleTimer) { clearTimeout(pdfWorker.idleTimer); pdfWorker.idleTimer = null }
      const id = ++pdfWorker.seq
      const timer = setTimeout(() => {
        if (pdfWorker.pending.has(id)) pdfWorkerStop()
      }, 30000)
      timer.unref?.()
      pdfWorker.pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ id, path: file, page, metadata }) + '\n', error => {
        if (!error) return
        if (pdfWorker.pending.delete(id)) { clearTimeout(timer); reject(error) }
      })
    })
  }
  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url || '/', 'http://localhost')
    if (pathname === '/api/cmc/native-tool') {
      if (!directBridge || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + toolToken)
        return respond(res, { message: 'Unauthorized' }, 401)
      try { return respond(res, await directBridge.collaboration.invoke(await bodyOf(req, 256 * 1024))) }
      catch (error) { return respond(res, { message: error.message }, 502) }
    }
    if (!current) return respond(res, { message: '正在连接' }, 503)
    if (pathname === '/api/cmc/pdf-preview' && process.platform === 'win32' && req.headers.authorization === auth) {
      if (req.method !== 'GET') return respond(res, { message: 'Method not allowed' }, 405)
      const file = searchParams.get('path')
      const page = Number(searchParams.get('page'))
      if (!file || file.length > 2048 || file.includes('\0') || !Number.isInteger(page) || page < 1) {
        return respond(res, { message: '无效的 PDF 预览请求' }, 400)
      }
      if (pdfWorker.pending.size >= 8) return respond(res, { message: 'PDF 正在加载，请重试' }, 429)
      try {
        const format = searchParams.get('format')
        const { id: _id, ...data } = await pdfRender(file, page, format === 'meta')
        if (format === 'png') {
          if (!data.image || data.stamp !== searchParams.get('stamp')) return respond(res, { message: 'PDF 已更新' }, 409)
          const bytes = Buffer.from(data.image, 'base64')
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' })
          return res.end(bytes)
        }
        return respond(res, data)
      } catch {
        return respond(res, { message: '无法渲染 PDF' }, 502)
      }
    }

    const base = req.url.startsWith('/api/')
    if (req.method === 'POST' && pathname === '/api/cmc/harness' && base && req.headers.authorization === auth) {
      try {
        const { id } = await bodyOf(req, 1024)
        if (!harnesses.has(id)) return respond(res, { message: '助手不存在' }, 400)
        return respond(res, await enqueue(() => switchHarness(id)))
      } catch (error) {
        const status = Number(error?.statusCode ?? error?.status)
        return respond(res, { message: error?.message || '无法切换助手' },
          Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502)
      }
    }
    if (pathname === '/api/cmc/harness' && req.headers.authorization === auth) {
      try {
        if (req.method === 'GET') {
          const active = current
          const [hidden, initialSessionId] = await Promise.all([readHiddenHarnesses(), active.resumeSessionId()])
          return respond(res, {
            current: active.harness, initialSessionId, nativePins, hiddenSessions: hiddenSessions(active.harness),
            items: [...harnesses].map(([id, label]) => ({
              id, label, hidden: hidden.has(id), tag: antigravityVariants.get(id),
            })),
          })
        }
        if (req.method === 'PATCH') {
          const { id, visible } = await bodyOf(req, 1024)
          if (!harnesses.has(id) || typeof visible !== 'boolean') return respond(res, { message: '无效的助手设置' }, 400)
          await enqueue(async () => {
            const hidden = await readHiddenHarnesses()
            if (visible) hidden.delete(id)
            else hidden.add(id)
            const temporary = visibilityFile + '.' + process.pid + '.' + randomBytes(4).toString('hex')
            await writeFile(temporary, JSON.stringify([...hidden]))
            await rename(temporary, visibilityFile)
          })
          return respond(res, { id, visible })
        }
        return respond(res, { message: 'Method not allowed' }, 405)
      } catch (error) {
        return respond(res, { message: error.message }, error.statusCode || 500)
      }
    }
    return current.handle(req, res)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => current?.upgrade(req, socket, head))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + server.address().port
  try { current = await prepareBridge(await openBridge(api, initialThread)) }
  catch (error) { server.close(); throw error }
  const root = current
  return {
    url, password, selected: root.selected,
    close() {
      closed = true
      releaseParked()
      pdfWorkerStop()
      void enqueue(saveOwners).catch(error => console.warn('session ownership:', error.message))
      current.close()
      if (directBridge && current !== directBridge) directBridge.close()
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

async function bind(native, api, initialThread, auth, owners) {
  async function readNative(route, timeout = 15000) {
    const { url } = await native.ensure()
    const result = await fetch(url.origin + route, {
      headers: { Authorization: native.auth }, redirect: 'error', signal: AbortSignal.timeout(timeout),
    })
    if (!result.ok) throw Object.assign(new Error('OpenCode HTTP ' + result.status), { status: result.status })
    return result.json()
  }

  const collaboration = api.harness === 'opencode' ? nativeCollaboration(api, readNative) : null
  let nativeFocus
  const nativeZcodeChecks = new Map()
  async function hasNativeSession(thread, listed) {
    const id = thread.nativeSessionID
    if (!id) return false
    const route = '/api/session/' + encodeURIComponent(id)
    try {
      if (!listed?.has(id)) {
        const info = await readNative(route)
        if ((info?.data ?? info)?.id !== id) return false
      }
      if (api.harness !== 'zcode') return true
      const cached = nativeZcodeChecks.get(id)
      if (cached?.expires > Date.now()) return !cached.detached
      // A first turn interrupted by closing OpenCode leaves an empty local
      // reply, while its gateway execution and history continue in ZCode.
      const { data } = await readNative(route + '/message?limit=3')
      const aborted = data?.find(message => message.type === 'assistant')
      const detached = data?.length === 2 && data.some(message => message.type === 'user') &&
        aborted?.finish === 'error' && aborted.error?.type === 'aborted' &&
        !aborted.content?.some(part => part.type === 'text' && part.text?.trim())
      nativeZcodeChecks.delete(id)
      nativeZcodeChecks.set(id, { detached, expires: Date.now() + 5000 })
      if (nativeZcodeChecks.size > 128) nativeZcodeChecks.delete(nativeZcodeChecks.keys().next().value)
      return !detached
    } catch (error) {
      if (error.status === 404) return false
      throw error
    }
  }

  function sessionTime(thread, status = thread.status) {
    const created = timeOf(thread.createdAt)
    const updated = timeOf(thread.updatedAt)
    if (BUSY(status)) return { created, updated, busy: updated || created }
    const idle = timeOf(thread.completedAt) || updated || created
    return { created, updated, idle, ...(thread.unread !== true && { viewed: idle }) }
  }

  const knownRaw = new Map(), archivedIds = new Set(), rowsById = new Map(), streams = new Set(), responses = new Set()
  // Models already bound to cross-harness child sessions opened in this window.
  // Their provider/catalog rows are supplemented into /api/model and
  // /api/provider so the child header and context meter resolve a real limit.
  const foreignBoundModels = new Set()
  let foreignModelsCache = [], foreignModelsAt = 0
  let lastThread = initialThread, pinRanks = null, pinsExpires = 0
  let knownRevision = 0, expires = 0, base = null, snapshot = null, snapshotBase = null, snapshotRevision = -1, baseLoad = null

  const invalidate = () => { expires = 0 }

  function ingest(threads, archived = false) {
    let changed = false
    for (const thread of threads ?? []) {
      if (!thread || typeof thread.id !== 'string' || !thread.id) continue
      knownRaw.set(thread.id, thread)
      if (!thread.subagent && !thread.parentThreadId && ownsThread(api.harness, thread))
        owners.set(sessionId(thread.id), api.harness)
      if (archived) archivedIds.add(thread.id)
      else archivedIds.delete(thread.id)
      changed = true
    }
    if (changed) knownRevision++
    return changed
  }

  // Gateway pin ranks still describe gateway thread pages. The desktop
  // manages its own pinned section.
  async function readPins() {
    if (api.harness !== 'codex') return null
    if (pinRanks && Date.now() < pinsExpires) return pinRanks
    try {
      const result = await gatewayRequest('/api/sidebar/pins')
      if (!Array.isArray(result?.pinned)) return pinRanks
      pinRanks = new Map(result.pinned.map((id, i) => [id, i + 1]))
      for (const id of pinRanks.keys()) owners.set(sessionId(id), api.harness)
      pinsExpires = Date.now() + 2000
      return pinRanks
    } catch { return pinRanks }
  }

  function pinnedOf(thread) {
    const rank = pinRanks?.get(thread.id)
    if (rank !== undefined) return rank
    const index = thread.pinnedIndex == null ? -1 : Number(thread.pinnedIndex)
    return Number.isFinite(index) && index >= 0 ? index : null
  }

  function refreshStreams() { for (const res of streams) res.destroy() }

  function noteForeignModel(row, model) {
    if (!row || row.agent === api.harness) return
    const value = typeof model === 'string' && model ? model
      : typeof row.info?.model?.id === 'string' && row.info.model.id ? row.agent + '::' + row.info.model.id : ''
    if (value) foreignBoundModels.add(value)
  }

  function buildCatalog(nativeProjects, gatewayProjects, threads) {
    const projects = new Map(), roots = new Map()
    const addRoot = (directory, id) => {
      const norm = canonical(directory)
      if (norm && !roots.has(norm)) roots.set(norm, id)
    }
    // Gateway projects carry the authoritative name and recency order (the page
    // Android reads from /api/sidebar). Native OpenCode projects only fill
    // directories the gateway does not cover.
    for (const project of Array.isArray(gatewayProjects) ? gatewayProjects : []) {
      if (!project) continue
      const directory = project.path ?? project.canonical ?? project.worktree ?? ''
      const norm = canonical(directory)
      if (!norm || roots.has(norm)) continue
      const display = stripExtended(directory)
      const id = typeof project.id === 'string' && project.id && !projects.has(project.id) ? project.id : key(norm)
      if (!projects.has(id)) {
        projects.set(id, {
          id, name: project.name || baseName(display),
          canonical: display, worktree: display,
          ...(typeof project.trusted === 'boolean' ? { trusted: project.trusted } : {}),
          time: { created: 0, updated: 0 },
        })
      }
      roots.set(norm, id)
    }
    for (const project of nativeProjects ?? []) {
      if (!project || typeof project.id !== 'string' || !project.id) continue
      const copy = { ...project, time: { ...(project.time ?? {}) } }
      for (const field of ['canonical', 'worktree', 'path']) {
        if (typeof copy[field] === 'string') copy[field] = stripExtended(copy[field])
      }
      const norm = canonical(copy.canonical ?? copy.worktree ?? copy.path ?? '')
      if ((norm && roots.has(norm)) || projects.has(copy.id)) continue
      projects.set(copy.id, copy)
      if (norm) roots.set(norm, copy.id)
    }

    const sessions = new Map(), rowsForThread = new Map()
    for (const thread of threads ?? []) {
      if (!thread || typeof thread.id !== 'string' || !thread.id) continue
      const id = sessionId(thread.id)
      const directory = stripExtended(thread.projectPath)
      const norm = canonical(directory)
      const projectID = roots.get(norm) ?? key(norm)
      const created = timeOf(thread.createdAt), updated = timeOf(thread.updatedAt)
      let project = projects.get(projectID)
      if (!project && norm) {
        project = {
          id: projectID, name: baseName(directory), canonical: stripExtended(directory),
          worktree: stripExtended(directory), time: { created, updated },
        }
        projects.set(projectID, project)
        roots.set(norm, projectID)
      }
      if (project) {
        const currentCreated = Number(project.time?.created)
        const currentUpdated = Number(project.time?.updated)
        project.time = {
          ...(project.time ?? {}),
          created: currentCreated > 0 ? (created > 0 ? Math.min(currentCreated, created) : currentCreated) : created,
          updated: Math.max(Number.isFinite(currentUpdated) ? currentUpdated : 0, updated),
        }
      }
      const parentThread = thread.subagent?.parentThreadId || thread.parentThreadId
      const childModel = parentThread && thread.harness && thread.subagent?.model
      const archived = archivedIds.has(thread.id)
      const info = {
        id, projectID, location: { directory },
        title: typeof thread.title === 'string' && thread.title.trim() ? thread.title.trim() : thread.id,
        time: { ...sessionTime(thread), ...(archived ? { archived: updated || created } : {}) },
        ...(parentThread ? { parentID: sessionId(parentThread) } : {}),
        ...(childModel ? { model: modelRef({ model: childModel, harness: thread.harness }, thread.subagent.effort) } : {}),
      }
      let row = rowsById.get(id)
      if (!row) {
        row = { info, thread: thread.id, status: thread.status || 'idle', agent: thread.harness || api.harness }
        rowsById.set(id, row)
      } else {
        row.info = info
        row.thread = thread.id
        row.status = thread.status || row.status || 'idle'
        row.agent = thread.harness || row.agent || api.harness
      }
      row.nativeSessionID = typeof thread.nativeSessionID === 'string' && thread.nativeSessionID
        ? thread.nativeSessionID : undefined
      row.pinnedIndex = pinnedOf(thread) ?? -1
      row.subagent = thread.subagent
      row.parentThreadId = parentThread
      row.raw = thread
      sessions.set(id, row)
      rowsForThread.set(thread.id, row)
    }
    for (const project of projects.values()) {
      const created = Number(project.time?.created), updated = Number(project.time?.updated)
      project.time = {
        ...(project.time ?? {}),
        created: Number.isFinite(created) ? created : 0,
        updated: Number.isFinite(updated) ? updated : 0,
      }
    }
    return { projects, sessions, rowsForThread }
  }

  async function fetchThreadPage(params) {
    if (typeof api.threadPage === 'function') return api.threadPage(params)
    if (typeof api.threads === 'function') {
      const rows = await api.threads(params.get('project') ?? undefined, params.get('include') ?? undefined)
      return { threads: Array.isArray(rows) ? rows : [], hasMore: false }
    }
    throw new Error('服务接口不可用')
  }

  async function readGatewayProjects() {
    if (typeof api.request !== 'function') return []
    const query = new URLSearchParams({ limit: '20000' })
    if (lastThread) query.set('threadId', lastThread)
    try {
      const sidebar = await api.request('/api/sidebar?' + query)
      if (Array.isArray(sidebar?.projects)) return sidebar.projects
      if (Array.isArray(sidebar?.allowedProjects)) return sidebar.allowedProjects
    } catch { /* Project enrichment is best effort; native projects still load. */ }
    try {
      const result = await api.request('/api/projects')
      if (Array.isArray(result?.projects)) return result.projects
    } catch { /* The gateway may not expose the project list projection. */ }
    return []
  }

  async function fetchThreadDirect(threadId) {
    if (typeof api.threadById === 'function') return api.threadById(threadId)
    if (typeof api.request !== 'function') return undefined
    const params = new URLSearchParams({ include: threadId, subagents: 'running', limit: '1' })
    const page = await api.request('/api/threads?' + params)
    return (Array.isArray(page?.threads) ? page.threads : []).find(thread => thread?.id === threadId)
  }

  // Load one thread straight from the gateway, bypassing the window-scoped
  // threadPage filter. A cross-harness child is kept only when its root
  // ancestor (or the thread itself) belongs to this window; the ancestor
  // chain is ingested alongside it so parent lookups resolve.
  async function loadThreadDirect(threadId) {
    if (typeof threadId !== 'string' || !threadId) return undefined
    if (knownRaw.has(threadId)) return knownRaw.get(threadId)
    let thread
    try { thread = await fetchThreadDirect(threadId) } catch { return undefined }
    if (!thread) return undefined
    const chain = [thread]
    const seen = new Set([thread.id])
    let cursorThread = thread
    for (let depth = 0; depth < 32; depth++) {
      const parentId = cursorThread.subagent?.parentThreadId || cursorThread.parentThreadId
      if (typeof parentId !== 'string' || !parentId || seen.has(parentId)) break
      seen.add(parentId)
      let parent = knownRaw.get(parentId)
      if (!parent) {
        try { parent = await fetchThreadDirect(parentId) } catch { parent = undefined }
      }
      if (!parent) break
      chain.push(parent)
      cursorThread = parent
    }
    const root = chain[chain.length - 1]
    if (!ownsThread(api.harness, thread) && !ownsThread(api.harness, root) && root.id !== initialThread) return undefined
    ingest(chain)
    invalidate()
    return thread
  }

  async function loadBase() {
    // The desktop issues /api/project, /api/session and /api/session/active
    // together on open/reconnect. Share one base read across them instead of
    // fetching the same project/thread pages once per caller.
    if (baseLoad) return baseLoad
    if (base && Date.now() < expires) return base
    baseLoad = (async () => {
      expires = Date.now() + 5000
      try {
        const params = new URLSearchParams({ subagents: 'running', limit: '60' })
        if (initialThread) params.set('include', initialThread)
        const [nativeProjects, page, gatewayProjects] = await Promise.all([
          readNative('/api/project'),
          fetchThreadPage(params).catch(error => {
            if (initialThread) throw error
            console.warn('会话暂时不可用', error.message)
            return { threads: [] }
          }),
          readGatewayProjects(),
          readPins(),
        ])
        if (Array.isArray(page?.threads)) ingest(page.threads)
        if (initialThread && !knownRaw.has(initialThread)) await loadThreadDirect(initialThread)
        base = {
          nativeProjects: Array.isArray(nativeProjects) ? nativeProjects : (nativeProjects?.data ?? []),
          gatewayProjects,
        }
        return base
      } catch (error) {
        expires = 0
        throw error
      }
    })().finally(() => { baseLoad = null })
    return baseLoad
  }

  async function index() {
    const current = await loadBase()
    if (!snapshot || snapshotBase !== current || snapshotRevision !== knownRevision) {
      snapshot = buildCatalog(current.nativeProjects, current.gatewayProjects, [...knownRaw.values()])
      snapshotBase = current
      snapshotRevision = knownRevision
    }
    return snapshot
  }

  const childThreads = new Map()
  function registerChild(thread) {
    const id = sessionId(thread)
    childThreads.set(id, thread)
    return id
  }

  // Desktop resolves saved pins concurrently on reconnect. Share each
  // fallback directory read across misses in this bridge.
  const directoryReads = new Map()
  function directoryRead(route, load) {
    if (!directoryReads.has(route)) {
      directoryReads.set(route, load().finally(() => directoryReads.delete(route)))
    }
    return directoryReads.get(route)
  }

  async function findRow(id) {
    const owner = owners.get(id)
    if (owner && owner !== api.harness && !childThreads.has(id) && !rowsById.has(id)) return undefined
    let catalog = await index()
    let row = catalog.sessions.get(id) || rowsById.get(id)
    if (row) { noteForeignModel(row); return row }
    if (childThreads.has(id)) {
      if (!await loadThreadDirect(childThreads.get(id))) return undefined
      row = (await index()).sessions.get(id)
      if (row) noteForeignModel(row)
      return row
    }
    if (typeof api.request === 'function') {
      try {
        const route = '/api/threads/archived?agent=' + encodeURIComponent(api.harness)
        const archived = await directoryRead(route, () => api.request(route))
        if (Array.isArray(archived?.threads)) {
          ingest(archived.threads, true)
          catalog = await index()
          row = catalog.sessions.get(id) || rowsById.get(id)
          if (row) { noteForeignModel(row); return row }
        }
      } catch { /* Fall through to the complete active projection. */ }
    }
    try {
      const params = new URLSearchParams({ subagents: 'running' })
      if (initialThread) params.set('include', initialThread)
      const page = await directoryRead('active', () => fetchThreadPage(params))
      if (Array.isArray(page?.threads)) {
        ingest(page.threads)
        catalog = await index()
        row = catalog.sessions.get(id) || rowsById.get(id)
        if (row) { noteForeignModel(row); return row }
      }
    } catch { /* Fall through to the unfiltered scan below. */ }
    // A cross-harness child is filtered out of threadPage, so scan the
    // unfiltered gateway projection for this session hash. Only the matching
    // thread and its ancestors are ingested, and only when the root of the
    // chain belongs to this window (or is this window's initial thread).
    if (typeof api.request === 'function') {
      try {
        const params = new URLSearchParams({ subagents: 'running', limit: '20000' })
        const route = '/api/threads?' + params
        const page = await directoryRead(route, () => api.request(route))
        const threads = Array.isArray(page?.threads) ? page.threads : []
        const target = threads.find(thread => thread && sessionId(thread.id) === id)
        if (target) {
          const pool = new Map(threads.map(thread => [thread.id, thread]))
          const chain = [target]
          const seen = new Set([target.id])
          let cursorThread = target
          for (let depth = 0; depth < 32; depth++) {
            const parentId = cursorThread.subagent?.parentThreadId || cursorThread.parentThreadId
            if (typeof parentId !== 'string' || !parentId || seen.has(parentId)) break
            seen.add(parentId)
            const parent = pool.get(parentId) || knownRaw.get(parentId)
            if (!parent) break
            chain.push(parent)
            cursorThread = parent
          }
          const root = chain[chain.length - 1]
          if (ownsThread(api.harness, target) || ownsThread(api.harness, root) || root.id === initialThread) {
            ingest(chain)
            catalog = await index()
            row = catalog.sessions.get(id) || rowsById.get(id)
            if (row) noteForeignModel(row)
          }
        }
      } catch { /* Unknown id. */ }
    }
    return row
  }

  function updateKnownThread(threadId, patch) {
    const raw = knownRaw.get(threadId)
    if (!raw) return
    knownRaw.set(threadId, { ...raw, ...patch })
    knownRevision++
    invalidate()
  }

  async function gatewayRequest(route, body, method = body == null ? 'GET' : 'POST') {
    if (typeof api.request !== 'function') throw new Error('服务接口不可用')
    return api.request(route, body, {}, undefined, method)
  }

  const prepareTaskLinks = taskCards(gatewayRequest, id => knownRaw.get(id), ingest, registerChild)

  async function completeCmcRows() {
    const rows = []
    let limit = 200
    let previousSignature = ''
    for (let attempt = 0; attempt < 8; attempt++) {
      const params = new URLSearchParams({ subagents: 'running', limit: String(limit) })
      if (initialThread) params.set('include', initialThread)
      const page = await fetchThreadPage(params)
      const current = Array.isArray(page?.threads) ? page.threads : []
      const signature = current.map(thread => thread.id).join(',')
      if (signature === previousSignature && page.hasMore) break
      previousSignature = signature
      if (!page.hasMore || limit >= 20000) {
        ingest(current)
        for (const thread of current) rows.push(thread)
        const unique = new Map(rows.map(thread => [thread.id, thread]))
        return [...unique.values()]
      }
      const next = Math.min(20000, Math.max(limit * 2, current.length + 1))
      ingest(current)
      for (const thread of current) rows.push(thread)
      if (next <= limit) break
      limit = next
    }
    if (!rows.length) {
      const params = new URLSearchParams({ subagents: 'running' })
      if (initialThread) params.set('include', initialThread)
      try {
        const page = await fetchThreadPage(params)
        if (Array.isArray(page?.threads)) rows.push(...page.threads)
      } catch { /* Return what is known. */ }
    }
    ingest(rows)
    return rows
  }

  function listFilters(query) {
    return {
      order: query.get('order') ?? 'desc',
      parentID: query.get('parentID'),
      archived: query.get('archived'),
      search: query.get('search') ?? '',
      directory: query.get('directory') ?? query.get('location[directory]') ?? '',
      project: query.get('project') ?? query.get('projectID') ?? '',
      subpath: query.get('subpath') ?? '',
    }
  }

  function filtersFromNativeCursor(value) {
    const archived = value.archived === true ? 'true' : value.archived === false ? 'false'
      : typeof value.archived === 'string' ? value.archived : null
    return {
      order: value.order === 'asc' ? 'asc' : value.order === 'desc' ? 'desc' : 'desc',
      parentID: value.parentID === undefined || value.parentID === null ? null : String(value.parentID),
      archived,
      search: typeof value.search === 'string' ? value.search : '',
      directory: typeof value.directory === 'string' ? value.directory : '',
      project: typeof value.project === 'string' ? value.project : '',
      subpath: typeof value.subpath === 'string' ? value.subpath : '',
    }
  }

  function encodeNativeListCursor(filters, anchor, direction) {
    const value = { anchor: { id: anchor.id, time: anchor.updated, direction } }
    if (filters.order) value.order = filters.order
    if (filters.search) value.search = filters.search
    if (filters.parentID !== null && filters.parentID !== undefined && filters.parentID !== '') value.parentID = String(filters.parentID)
    if (filters.archived === 'true' || filters.archived === 'false') value.archived = String(filters.archived)
    if (filters.directory) value.directory = filters.directory
    else if (filters.project) {
      value.project = filters.project
      if (filters.subpath) value.subpath = filters.subpath
    }
    return Buffer.from(JSON.stringify(value)).toString('base64url')
  }

  function entryOf(id, info, raw) {
    return {
      updated: raw ? timeOf(raw.updatedAt) : timeOf(info?.time?.updated),
      id: raw ? sessionId(raw.id) : info.id,
      info, raw,
    }
  }

  function compareEntries(a, b, order) {
    if (a.updated !== b.updated) return order === 'asc' ? a.updated - b.updated : b.updated - a.updated
    if (a.id === b.id) return 0
    const id = a.id < b.id ? -1 : 1
    return order === 'asc' ? id : -id
  }

  function anchorEntry(entry) {
    return { updated: entry.updated, id: entry.id }
  }

  function childCompare(a, b, order) {
    let value = a.updatedAt.localeCompare(b.updatedAt)
    if (!value) value = a.id.localeCompare(b.id)
    return order === 'asc' ? value : -value
  }

  function childAnchor(entry) {
    return { updatedAt: entry.updatedAt, id: entry.id }
  }

  function encodeChildrenCursor(parentThread, filters, direction, anchor) {
    return encodeBridgeCursor({
      v: 1, kind: 'children', parent: parentThread, order: filters.order,
      direction, anchor,
    })
  }

  async function childrenList(parent, query, cursorState) {
    const rawOrder = cursorState?.order ?? query.get('order') ?? 'desc'
    if (rawOrder !== 'asc' && rawOrder !== 'desc') badRequest('Invalid order')
    const limit = positiveInteger(query.get('limit'), 50, 20000)
    if (limit === null) badRequest('Invalid limit')
    const direction = cursorState?.direction ?? 'next'
    const effectiveOrder = direction === 'previous'
      ? (rawOrder === 'asc' ? 'desc' : 'asc')
      : rawOrder
    const anchor = cursorState?.anchor ?? null
    const runningParams = new URLSearchParams({
      subagents: 'running', limit: '200', include: parent.thread,
    })
    const pageSize = Math.min(200, limit)
    // A parent may delegate to another harness. Keep the window's root list
    // scoped to its harness, and use the parent relation for its child list.
    const runningPage = await gatewayRequest('/api/threads?' + runningParams)
    const runningRows = Array.isArray(runningPage?.threads) ? runningPage.threads : []
    let historyRows = []
    if (direction === 'previous' || effectiveOrder === 'asc') {
      // The gateway history cursor only pages the desc/next direction. For
      // asc or previous pages, walk its cursor chain locally until the
      // requested side of the anchor is covered, instead of filtering the
      // first gateway page (which loses anchors beyond 200 children).
      let cursorArg = ''
      for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
        const params = new URLSearchParams({
          subagents: 'history', parent: parent.thread, limit: String(pageSize),
        })
        if (cursorArg) params.set('cursor', cursorArg)
        const page = await gatewayRequest('/api/threads?' + params)
        const rows = Array.isArray(page?.threads) ? page.threads : []
        historyRows.push(...rows)
        if (!rows.length || typeof page?.nextCursor !== 'string' || !page.nextCursor) break
        if (historyRows.length >= 20000) break
        if (anchor) {
          const beyond = historyRows.filter(thread =>
            childCompare({ updatedAt: String(thread.updatedAt ?? ''), id: thread.id }, anchor, effectiveOrder) > 0).length
          // In asc order the page after the anchor is the smallest entries
          // beyond it, which sit at the end of the desc stream segment just
          // before the anchor itself; stopping at `limit` beyond entries
          // would return the newest segment instead. In desc order the page
          // is the first beyond entries met, so `limit` is enough there.
          const anchorSeen = historyRows.some(thread =>
            String(thread.updatedAt ?? '') === anchor.updatedAt && thread.id === anchor.id)
          if (effectiveOrder === 'asc' ? anchorSeen : beyond >= limit) break
        }
        cursorArg = page.nextCursor
      }
    } else {
      const historyParams = new URLSearchParams({
        subagents: 'history', parent: parent.thread, limit: String(pageSize),
      })
      if (cursorState?.anchor && direction === 'next' && effectiveOrder === 'desc') {
        const cursor = Buffer.from(JSON.stringify([cursorState.anchor.updatedAt, cursorState.anchor.id])).toString('base64url')
        historyParams.set('cursor', cursor)
      }
      const historyPage = await gatewayRequest('/api/threads?' + historyParams)
      historyRows = Array.isArray(historyPage?.threads) ? historyPage.threads : []
    }
    const parentsOf = thread => thread.subagent?.parentThreadId || thread.parentThreadId
    const directRunning = runningRows.filter(thread => parentsOf(thread) === parent.thread)
    const directHistory = historyRows.filter(thread => parentsOf(thread) === parent.thread)
    ingest([...directRunning, ...directHistory])
    const catalog = await index()

    const entries = new Map()
    for (const thread of directHistory) {
      const row = catalog.rowsForThread.get(thread.id)
      if (!row) continue
      entries.set(thread.id, {
        updatedAt: String(thread.updatedAt ?? ''), id: thread.id, raw: thread, info: row.info,
      })
    }
    for (const thread of directRunning) {
      const row = catalog.rowsForThread.get(thread.id)
      if (!row) continue
      entries.set(thread.id, {
        updatedAt: String(thread.updatedAt ?? ''), id: thread.id, raw: thread, info: row.info,
      })
    }
    let all = [...entries.values()]
    if (anchor) all = all.filter(entry => childCompare(entry, anchor, effectiveOrder) > 0)
    all.sort((a, b) => childCompare(a, b, effectiveOrder))
    let page = all.slice(0, Math.min(200, limit))
    if (direction === 'previous') page = page.reverse()
    const cursor = {}
    if (page.length) {
      cursor.previous = encodeChildrenCursor(parent.thread, { order: rawOrder }, 'previous', childAnchor(page[0]))
      cursor.next = encodeChildrenCursor(parent.thread, { order: rawOrder }, 'next', childAnchor(page[page.length - 1]))
    }
    return { data: page.map(entry => entry.info), cursor }
  }

  async function sessionList(req, query) {
    const rawCursor = query.get('cursor')
    let own = null, nativeCursorValue = null
    if (rawCursor) {
      const decoded = decodeBridgeCursor(rawCursor)
      if (!decoded) badRequest('Invalid cursor')
      if (decoded.v === 1 && decoded.kind === 'children') {
        if (typeof decoded.parent !== 'string' || !decoded.parent
          || !['asc', 'desc'].includes(decoded.order)
          || !['next', 'previous'].includes(decoded.direction)
          || !decoded.anchor || typeof decoded.anchor.updatedAt !== 'string' || typeof decoded.anchor.id !== 'string')
          badRequest('Invalid cursor')
        const parent = rowsById.get(sessionId(decoded.parent)) || (await index()).sessions.get(sessionId(decoded.parent))
        if (!parent) return { data: [], cursor: {} }
        return childrenList(parent, query, decoded)
      }
      if (decoded.v === 1 && decoded.kind === 'list') {
        if (!decoded.filters || typeof decoded.filters !== 'object'
          || !['asc', 'desc'].includes(decoded.filters.order)
          || !['next', 'previous'].includes(decoded.direction)
          || !decoded.anchor || typeof decoded.anchor.id !== 'string'
          || !Number.isFinite(decoded.anchor.updated))
          badRequest('Invalid cursor')
        own = decoded
      } else if (decoded.anchor && typeof decoded.anchor.id === 'string' && Number.isFinite(decoded.anchor.time)) {
        nativeCursorValue = decoded
      } else badRequest('Invalid cursor')
    }
    const limit = positiveInteger(query.get('limit'), 50, 20000)
    if (limit === null) badRequest('Invalid limit')
    const queryParent = query.get('parentID')
    const filters = own?.filters
      ?? (nativeCursorValue ? filtersFromNativeCursor(nativeCursorValue) : listFilters(query))
    if (filters.order !== 'asc' && filters.order !== 'desc') badRequest('Invalid order')

    const parentID = own?.filters?.parentID
      ?? (nativeCursorValue ? filtersFromNativeCursor(nativeCursorValue).parentID : queryParent)
    if (!own && !nativeCursorValue && typeof parentID === 'string' && parentID.startsWith('ses_cmc')) {
      const parent = rowsById.get(parentID) || (await index()).sessions.get(parentID) || await findRow(parentID)
      if (!parent) return { data: [], cursor: {} }
      return childrenList(parent, query, null)
    }
    if (typeof parentID === 'string' && parentID && parentID !== 'null' && !parentID.startsWith('ses_cmc')) {
      return readNative(req.url)
    }

    const direction = own?.direction ?? (nativeCursorValue?.anchor?.direction === 'previous' ? 'previous' : 'next')
    const previous = direction === 'previous'
    const order = filters.order
    let anchor = own?.anchor
      ?? (nativeCursorValue
        ? { updated: nativeCursorValue.anchor.time, id: nativeCursorValue.anchor.id }
        : null)
    const relativeToAnchor = entry => {
      if (!anchor) return 0
      const value = compareEntries(entry, anchor, order)
      return previous ? -value : value
    }

    const catalogBefore = await index()
    const norms = []
    let projectApiPath = ''
    if (filters.directory) {
      norms.push(canonical(filters.directory))
      projectApiPath = filters.directory
    }
    if (filters.project) {
      const project = catalogBefore.projects.get(filters.project)
      let directory = project ? (project.canonical ?? project.worktree ?? project.path) : ''
      if (!directory && /[\\/]/.test(filters.project)) directory = filters.project
      if (directory) {
        norms.push(canonical(directory))
        if (!projectApiPath) projectApiPath = directory
      } else {
        norms.push('\u0000')
      }
    }
    const search = String(filters.search || '').toLowerCase()
    const rootOnly = parentID === 'null' || parentID === null || parentID === undefined || parentID === ''
    const matchesBase = thread => {
      if (!thread || typeof thread.id !== 'string') return false
      if (rootOnly && (thread.subagent || thread.parentThreadId)) return false
      if (norms.length && norms.some(norm => canonical(thread.projectPath || '') !== norm)) return false
      if (search && !String(thread.title || '').toLowerCase().includes(search)) return false
      return true
    }

    let cmcRaw = [], cmcHasMore = false, asked = own?.cmcLimit ?? limit
    if (filters.archived === 'true') {
      const result = await gatewayRequest('/api/threads/archived?agent=' + encodeURIComponent(api.harness))
      cmcRaw = Array.isArray(result?.threads) ? result.threads : []
      ingest(cmcRaw, true)
    } else {
      let previousSignature = ''
      while (true) {
        const params = new URLSearchParams({
          subagents: 'running', limit: String(Math.min(20000, Math.max(1, asked))),
        })
        if (initialThread) params.set('include', initialThread)
        if (projectApiPath) params.set('project', projectApiPath)
        const page = await fetchThreadPage(params)
        const fetched = Array.isArray(page?.threads) ? page.threads : []
        const archivedNow = filters.archived === 'false' ? new Set(archivedIds) : null
        ingest(fetched)
        cmcRaw = archivedNow ? fetched.filter(thread => !archivedNow.has(thread.id)) : fetched
        cmcHasMore = Boolean(page?.hasMore)
        if (!cmcHasMore) break
        // Pins and explicitly included rows do not establish how far the descending
        // gateway page extends. A bound native session does not fill a CMC slot.
        const mainPage = cmcRaw.filter(thread => thread.id !== initialThread && pinnedOf(thread) === null &&
          !thread.subagent && !thread.parentThreadId)
        if (order === 'desc') {
          if (previous) {
            if (anchor && mainPage.some(thread => relativeToAnchor(entryOf(sessionId(thread.id), null, thread)) < 0)) break
          } else {
            const candidateCount = mainPage.filter(thread => !thread.nativeSessionID && matchesBase(thread) &&
              (!anchor || relativeToAnchor(entryOf(sessionId(thread.id), null, thread)) > 0)).length
            if (candidateCount >= limit) break
          }
        }
        const signature = cmcRaw.map(thread => thread.id).join(',')
        if (signature === previousSignature) break
        previousSignature = signature
        const next = Math.min(20000, Math.max(asked * 2, asked + limit))
        if (next <= asked) break
        asked = next
      }
    }

    const nativeRoute = nativeCursorValue
      ? '/api/session?' + new URLSearchParams({ cursor: rawCursor, limit: String(limit) }).toString()
      : own && anchor
        ? '/api/session?' + new URLSearchParams({
          cursor: encodeNativeListCursor(filters, anchor, direction), limit: String(limit),
        }).toString()
        : req.url
    const listing = await readNative(nativeRoute)
    const nativeData = Array.isArray(listing) ? listing : (Array.isArray(listing?.data) ? listing.data : [])
    const catalog = await index()
    const nativeIds = new Set()
    const combined = new Map()
    for (const info of nativeData) {
      if (!info || typeof info.id !== 'string') continue
      nativeIds.add(info.id)
      if (!info.parentID && nativeId(info.id)) owners.set(info.id, api.harness)
      if (rootOnly && info.parentID) continue
      if (api.harness === 'zcode' && await api.threadForNativeSession?.(info.id) &&
          !(await hasNativeSession({ nativeSessionID: info.id }, nativeIds))) continue
      const entry = entryOf(info.id, info, null)
      if (anchor && relativeToAnchor(entry) <= 0) continue
      combined.set(entry.id, entry)
    }
    for (const thread of cmcRaw) {
      if (!matchesBase(thread)) continue
      const row = catalog.rowsForThread.get(thread.id)
      if (!row) continue
      if (await hasNativeSession(thread, nativeIds)) continue
      if (thread.nativeSessionID) combined.delete(thread.nativeSessionID)
      const entry = entryOf(row.info.id, row.info, thread)
      if (anchor && relativeToAnchor(entry) <= 0) continue
      if (combined.has(entry.id)) continue
      combined.set(entry.id, entry)
    }
    const sorted = [...combined.values()].sort((a, b) => compareEntries(a, b, order))
    const page = previous ? sorted.slice(-limit) : sorted.slice(0, limit)
    const cursor = {}
    if (page.length) {
      const stateBase = { v: 1, kind: 'list', filters, cmcLimit: asked }
      cursor.previous = encodeBridgeCursor({
        ...stateBase, direction: 'previous', anchor: anchorEntry(page[0]),
      })
      cursor.next = encodeBridgeCursor({
        ...stateBase, direction: 'next', anchor: anchorEntry(page[page.length - 1]),
      })
    }
    return { data: page.map(entry => entry.info), cursor }
  }

  async function resolvePin(row, pinned) {
    const result = await gatewayRequest(
      '/api/threads/' + encodeURIComponent(row.thread) + '/pin',
      { pinned }, 'POST',
    )
    pinRanks = null
    pinsExpires = 0
    await readPins()
    const raw = knownRaw.get(row.thread)
    if (raw) {
      // Gateway pinnedIndex values are 1-based. Writing 0 here would jump a
      // freshly pinned non-Codex thread ahead of every existing pin, so fall
      // back to one past the current maximum instead.
      let pinnedIndex = pinRanks?.get(row.thread)
      if (pinnedIndex === undefined) {
        if (pinned) {
          let maxRank = -1
          for (const thread of knownRaw.values()) {
            if (thread.id === row.thread) continue
            const rank = pinRanks?.get(thread.id) ?? Number(thread.pinnedIndex)
            if (Number.isFinite(rank) && rank >= 0) maxRank = Math.max(maxRank, rank)
          }
          pinnedIndex = maxRank + 1
        } else pinnedIndex = -1
      }
      knownRaw.set(row.thread, { ...raw, pinnedIndex })
    }
    knownRevision++
    invalidate()
    live.notifyPinned(row, pinned)
    return result ?? { ok: true, pinned }
  }

  async function updateSession(row, input) {
    const body = input && typeof input === 'object' && !Array.isArray(input) ? input : null
    if (!body) badRequest('无效的会话更新')
    let result = { ok: true }
    if (body.title !== undefined) {
      if (typeof body.title !== 'string') badRequest('无效的会话标题')
      const title = body.title.trim()
      if (!title || title.length > 160) badRequest('会话标题需为 1–160 个字符')
      result = await gatewayRequest(
        '/api/threads/' + encodeURIComponent(row.thread),
        { title }, 'PATCH',
      )
      updateKnownThread(row.thread, { title })
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== 'boolean') badRequest('无效的归档状态')
      const action = body.archived ? 'archive' : 'unarchive'
      result = await gatewayRequest(
        '/api/threads/' + encodeURIComponent(row.thread) + '/' + action,
        undefined, 'POST',
      )
      if (body.archived) {
        if (result?.archived !== false) archivedIds.add(row.thread)
      } else archivedIds.delete(row.thread)
      knownRevision++
      invalidate()
    }
    if (body.pinned !== undefined) {
      if (typeof body.pinned !== 'boolean') badRequest('无效的置顶状态')
      result = await resolvePin(row, body.pinned)
    }
    if (body.title === undefined && body.archived === undefined && body.pinned === undefined) {
      badRequest('不支持的会话更新')
    }
    return result ?? { ok: true }
  }

  const readContext = (row, signal) => readSessionContext(api, row.thread, signal)

  // Mirror provider/index.mjs modelRegistration so a supplemented foreign
  // model carries the same fields (notably limit.context) the native
  // provider registration would have produced for it.
  function foreignModelEntry(m) {
    const { id, providerID } = modelRef(m)
    const declared = Array.isArray(m.inputModalities)
      ? m.inputModalities.filter(value => typeof value === 'string')
      : m.supportsImages ? ['text', 'image'] : ['text']
    const input = [...new Set(declared.filter(value => ['text', 'image', 'audio', 'video', 'pdf'].includes(value)))]
    if (!input.includes('text')) input.unshift('text')
    const output = Array.isArray(m.outputModalities)
      ? m.outputModalities.filter(value => typeof value === 'string') : ['text']
    const variantIds = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts.map(entry => typeof entry === 'string' ? entry : entry?.reasoningEffort) : []
    return {
      harness: m.harness,
      model: {
        id, modelID: id, providerID,
        name: modelDisplayName(m, id), family: modelFamily(id), type: 'chat',
        capabilities: {
          tools: m.capabilities?.tools === true, input, output: output.length ? output : ['text'],
        },
        limit: {
          context: Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : 200000,
          output: Number.isFinite(m.maxOutputTokens) && m.maxOutputTokens > 0 ? m.maxOutputTokens : 0,
        },
        time: { released: 0 },
        cost: Array.isArray(m.cost) ? m.cost : m.cost && typeof m.cost === 'object' ? [m.cost] : [],
        status: 'active', enabled: true,
        variants: [...new Set(variantIds.filter(value => typeof value === 'string' && value))].map(value => ({ id: value })),
      },
    }
  }

  async function foreignBoundEntries() {
    if (!foreignBoundModels.size || typeof api.models !== 'function') return []
    if (foreignModelsCache.length && Date.now() - foreignModelsAt < 10000) return foreignModelsCache
    const entries = [], seen = new Set()
    for (const bound of foreignBoundModels) {
      try {
        const boundHarness = modelHarness(bound)
        for (const m of await api.models(bound) ?? []) {
          if (!m || m.harness === api.harness || (boundHarness && m.harness !== boundHarness)) continue
          const key2 = m.harness + '::' + modelRef(m).id
          if (seen.has(key2)) continue
          seen.add(key2)
          entries.push(foreignModelEntry(m))
        }
      } catch { /* One unavailable bound model must not empty the whole catalog. */ }
    }
    foreignModelsCache = entries
    foreignModelsAt = Date.now()
    return entries
  }

  function supplementModelList(payload, entries) {
    const list = Array.isArray(payload) ? payload : payload?.data
    if (!Array.isArray(list)) return payload
    for (const { model } of entries) {
      if (!list.some(item => item && item.id === model.id && item.providerID === model.providerID)) list.push(model)
    }
    return payload
  }

  function supplementProviderList(payload, entries) {
    const list = Array.isArray(payload) ? payload : payload?.data
    if (!Array.isArray(list)) return payload
    const byProvider = new Map()
    for (const entry of entries) {
      const { providerID } = entry.model
      if (!byProvider.has(providerID)) byProvider.set(providerID, [])
      byProvider.get(providerID).push(entry)
    }
    for (const [providerID, group] of byProvider) {
      const { harness } = group[0]
      const models = group.map(entry => entry.model)
      let provider = list.find(item => item && item.id === providerID)
      if (!provider) {
        provider = {
          id: providerID,
          name: modelProviderName(harness) + (antigravityVariants.has(harness) ? '' : '（子会话）'),
          activation: 'enabled',
          package: 'aisdk:' + providerID,
          models: {},
        }
        list.push(provider)
      }
      if (Array.isArray(provider.models)) {
        for (const model of models) {
          if (!provider.models.some(item => item && (item.id === model.id || item.modelID === model.id))) provider.models.push(model)
        }
      } else {
        if (!provider.models || typeof provider.models !== 'object') provider.models = {}
        for (const model of models) if (!(model.id in provider.models)) provider.models[model.id] = model
      }
    }
    return payload
  }

  async function showNativeContext(row, page, context) {
    if (!context || !row.info.model) return
    const latest = page.data.find(message => message.type === 'assistant')
    if (!latest) return
    if (Number.isFinite(latest.time?.completed) && latest.time.completed >= (row.contextStep?.completed ?? 0))
      row.contextStep = { id: latest.id, completed: latest.time.completed }
    try {
      const { window } = await context
      if (!window) return
      // Only a real measurement may overwrite the projected step. When usage is
      // awaiting a fresh read (or unavailable) the gateway value is null and
      // the native step keeps whatever it already carried. Cross-harness
      // children project the same way once their bound model is known.
      if (Number.isSafeInteger(window.measured) && window.measured >= 0 && row.info.model) {
        // The gateway supplies a context total, not a per-channel split. Project
        // the total onto the latest step for OpenCode's held-context meter.
        latest.tokens = { input: window.measured }
        latest.model = row.info.model
      }
    } catch { /* The history remains available when usage is temporarily unavailable. */ }
  }
  async function readRecent() {
    await readPins()
    const { threads } = await fetchThreadPage(new URLSearchParams({ limit: '40', subagents: 'running' }))
    const roots = threads.filter(thread => !thread.subagent && !thread.parentThreadId && ownsThread(api.harness, thread))
    const rows = []
    for (const thread of roots) {
      rows.push({
        thread: thread.id, status: thread.status, pinnedIndex: pinnedOf(thread),
        nativeAlias: await hasNativeSession(thread),
        info: {
          id: sessionId(thread.id), title: thread.title?.trim() || thread.id,
          location: { directory: stripExtended(thread.projectPath) }, time: sessionTime(thread),
        },
      })
    }
    return rows
  }
  const live = observeSessions(api, liveSessions(api, invalidate), invalidate, readContext, prepareTaskLinks, readRecent)

  let selected = initialThread ? (await index()).sessions.get(sessionId(initialThread)) : undefined
  if (initialThread && !selected) selected = await findRow(sessionId(initialThread))
  if (initialThread && !selected) throw new Error('会话不存在或不可用')
  if (selected) {
    const settings = (await api.history(selected.thread, 1)).settings
    applySettings(live, selected, settings)
    noteForeignModel(selected, settings?.model)
    live.setFocus(selected)
    lastThread = selected.thread
  }

  // The most recent CMC thread this window showed for this harness; restored when
  // the window switches back.
  const remember = row => { if (row) { nativeFocus = undefined; lastThread = row.parentThreadId || row.thread } }
  async function resumeSessionId() {
    if (nativeFocus) return nativeFocus
    if (!lastThread) return undefined
    try {
      const row = (await index()).sessions.get(sessionId(lastThread)) || await findRow(sessionId(lastThread))
      return row?.info.id
    } catch { return undefined }
  }

  const authorized = req => req.headers.authorization === auth && req.url.startsWith('/api/')
  async function handle(req, res) {
    // Only responses still open when this bridge is replaced (SSE streams and
    // unfinished reads) are dropped with it; idle keep-alive sockets belong to
    // the stable listener and keep serving the bridge that replaced this one.
    responses.add(res)
    const settled = () => responses.delete(res)
    res.once('finish', settled)
    res.once('close', settled)
    function json(data, code = 200) {
      const body = JSON.stringify(data)
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }
    if (!authorized(req)) return json({ message: 'Unauthorized' }, 401)
    try {
      const { pathname: route, searchParams: query } = new URL(req.url, 'http://localhost')
      const media = req.method === 'GET' && /^\/api\/experimental\/media\/([a-f0-9]{64})$/.exec(route)
      if (media && await api.serveMedia(media[1], req, res)) return
      if (req.method === 'POST' && route === '/api/cmc/focus') {
        const { id, resume } = await bodyOf(req, 1024)
        if (collaboration && nativeId(id)) {
          nativeFocus = id
          live.setFocus(null)
          return json({ ok: true })
        }
        const row = id === null ? null : await findRow(id)
        if (id !== null && !row) return json({ message: 'Not found' }, 404)
        live.setFocus(row, resume === true)
        remember(row)
        return json({ ok: true })
      }
      const context = req.method === 'GET' && /^\/api\/experimental\/session\/(ses_cmc[\da-f]+)\/context\/usage$/.exec(route)
      if (context) {
        const row = await findRow(context[1])
        if (!row) return json({ message: 'Not found' }, 404)
        return json(await readContext(row))
      }
      const sid = query.get('session')
      if (collaboration && nativeId(sid) && route.startsWith('/api/cmc/')) {
        const info = await collaboration.info(sid)
        if (route === '/api/cmc/session-status') return json({
          sessionId: sid, isChild: !!info.parentID, parentSessionId: info.parentID,
        })
        if (route === '/api/cmc/subagents') {
          const root = info.parentID || sid
          const params = new URLSearchParams({ parentID: root, limit: '50', order: 'desc' })
          if (query.get('cursor')) params.set('cursor', query.get('cursor'))
          const page = await readNative('/api/session?' + params)
          const threads = page.data.filter(t => t.parentID === root).map(t => {
            const active = (t.time.busy || 0) > (t.time.idle || 0)
            return { id: t.id, sessionId: t.id, native: true, title: t.title || t.agent || t.id,
              active, status: active ? 'running' : t.outcome === 'error' ? 'failed' : 'completed', harness: 'opencode',
              model: t.model?.id, effort: t.model?.variant, updatedAt: t.time.updated }
          })
          const bound = await api.threadForNativeSession(root)
          if (!bound || query.get('cursor')) return json({ threads, parentSessionId: root, nextCursor: page.cursor?.next })
          query.set('session', registerChild(bound))
          const combined = (data, status = 200) => json({
            parentSessionId: root, nextCursor: page.cursor?.next, warning: data.warning || data.message,
            threads: [...threads, ...(status === 200 ? data.threads : [])].sort((a,b) =>
              Number(b.active) - Number(a.active) || new Date(b.updatedAt) - new Date(a.updatedAt)),
          })
          return await handlePanel({ api, req, route, query, json: combined, bodyOf, index, registerChild, findRow })
        }
        if (route.startsWith('/api/cmc/huddle/') || route === '/api/cmc/usage' || route === '/api/cmc/subagents/detail') {
          if (info.parentID) return json({message:'请回到父会话操作'}, 403)
          const thread = await collaboration.sync(sid)
          query.set('session', registerChild(thread))
          if (!knownRaw.has(thread)) await loadThreadDirect(thread)
        }
      }
      if (await handlePanel({ api, req, route, query, json, bodyOf, index, registerChild, findRow: id => rowsById.get(id) ?? findRow(id) })) return
      const cmc = route.startsWith('/api/session/ses_cmc') || route.startsWith('/api/cmc/')
      if (route === '/api/event' && req.method === 'GET') {
        const service = await native.ensure()
        req.headers.authorization = service.auth
        streams.add(res)
        res.once('close', () => streams.delete(res))
        return relay(service, req, res, undefined, stream => {
          live.attach(stream)
          // The desktop keeps loaded catalogs across short reconnects to
          // the same URL, even when the bridge now serves another harness.
          stream.sendEvent({ id: 'evt_' + randomBytes(16).toString('hex'),
            type: 'config.updated', created: Date.now(), data: {} })
        })
      }
      if (route === '/api/cmc/thread-id' && req.method === 'GET') {
        const id = query.get('session')
        if (!id || !/^ses_[\w-]+$/.test(id)) return json({ message: '无效的会话标识' }, 400)
        const threadId = id.startsWith('ses_cmc')
          ? (await findRow(id))?.thread
          : await api.threadForNativeSession(id)
        return threadId ? json({ threadId }) : json({ message: '会话尚未关联到网关' }, 404)
      }
      if (route === '/api/cmc/approvals' && req.method === 'GET') {
        const requests = await api.pending()
        const { sessions } = await index()
        return json({ data: requests.map(({ id, threadId, approvalType, title, detail }) => {
          const row = sessions.get(sessionId(threadId))
          return {
            id, threadId, approvalType, title, detail,
            session: row?.info.title || threadId,
            sessionId: sessionId(threadId),
            isChild: Boolean(row?.parentThreadId || row?.subagent?.parentThreadId),
          }
        }) })
      }
      if (route === '/api/cmc/approvals' && req.method === 'POST') {
        try { return json(await api.decide(await bodyOf(req, 1024 * 1024))) }
        catch (error) { return json({ message: error.message }, 409) }
      }
      if (route === '/api/cmc/session-status' && req.method === 'GET') {
        const requested = query.get('session')
        let row = null
        if (requested) {
          if (!/^ses_cmc[0-9a-f]+$/.test(requested)) return json({ message: '无效的会话标识' }, 400)
          row = await findRow(requested)
          if (!row) return json({ message: '会话不存在' }, 404)
        } else if (lastThread) {
          row = rowsById.get(sessionId(lastThread)) || (await index()).sessions.get(sessionId(lastThread))
            || await findRow(sessionId(lastThread))
        }
        if (!row) return json({ sessionId: null, pinned: false, isChild: false, pendingApprovals: 0, pendingQuestions: 0 })
        await readPins()
        const parentThreadId = row.parentThreadId || row.subagent?.parentThreadId
          || row.raw?.parentThreadId || row.raw?.subagent?.parentThreadId || null
        const isChild = Boolean(parentThreadId)
        let parentTitle = null
        if (isChild) {
          const parentRow = rowsById.get(sessionId(parentThreadId))
            || (await index()).sessions.get(sessionId(parentThreadId))
          parentTitle = parentRow?.info.title ?? knownRaw.get(parentThreadId)?.title ?? null
        }
        let pendingApprovals = 0, pendingQuestions = 0
        try {
          for (const approval of await api.pending(row.thread) ?? []) {
            if (approval?.approvalType === 'question') pendingQuestions++
            else pendingApprovals++
          }
        } catch { /* Counts stay at zero when the gateway read fails. */ }
        const rank = pinRanks?.get(row.thread)
          ?? (Number.isFinite(row.pinnedIndex) && row.pinnedIndex >= 0 ? row.pinnedIndex : null)
        return json({
          sessionId: row.info.id, threadId: row.thread, title: row.info.title,
          harness: row.agent, windowHarness: api.harness, pinned: rank !== null && rank !== undefined,
          isChild,
          parentSessionId: isChild ? sessionId(parentThreadId) : null,
          parentTitle, pendingApprovals, pendingQuestions,
          ...(isChild ? { huddleReadOnlyReason: '子会话不支持发起 Huddle，请回到父会话' } : {}),
        })
      }
      if (route === '/api/cmc/sessions' && req.method === 'GET') {
        const rows = await completeCmcRows()
        const catalog = await index()
        return json({ data: rows.map(thread => catalog.rowsForThread.get(thread.id)).filter(Boolean).map(row => ({
          id: row.info.id, title: row.info.title, directory: row.info.location.directory,
          agent: row.agent, status: row.status,
        })) })
      }
      const formReply = /^\/api\/session\/(ses_cmc[0-9a-f]+)\/form\/([^/]+)\/reply$/.exec(route)
      if (formReply && req.method === 'POST') {
        const row = await findRow(formReply[1])
        if (!row) return json({ message: '会话不存在' }, 404)
        let id
        try { id = decodeURIComponent(formReply[2]) } catch { return json({ message: '无效的提问编号' }, 400) }
        const form = (await live.readForms(row)).find(item => item.id === id)
        if (!form) return json({ message: '提问已处理或已失效' }, 404)
        const { answer } = await bodyOf(req, 1024 * 1024)
        if (!answer || typeof answer !== 'object' || Array.isArray(answer) ||
          !form.fields.every(({ key }) => Object.hasOwn(answer, key) && typeof answer[key] === 'string' && answer[key].trim()))
          return json({ message: '请回答所有问题' }, 400)
        const answers = Object.fromEntries(form.fields.map(({ key }) => [key, answer[key]]))
        const result = await live.submitForm(row, form, answers)
        return json(result ?? { ok: true })
      }
      const permissionReply = /^\/api\/session\/(ses_cmc[0-9a-f]+)\/permission\/([^/]+)\/reply$/.exec(route)
      if (permissionReply && req.method === 'POST') {
        const row = await findRow(permissionReply[1])
        if (!row) return json({ message: '会话不存在' }, 404)
        let decodedId
        try { decodedId = decodeURIComponent(permissionReply[2]) } catch { return json({ message: '无效的权限编号' }, 400) }
        let decision
        try { ({ decision } = await bodyOf(req, 8192)) } catch { return json({ message: '请求内容无效' }, 400) }
        if (!['once', 'always', 'reject'].includes(decision)) return json({ message: '无效的审批结果' }, 400)
        const perm = ((await live.readPermissions?.(row)) ?? []).find(item => item && item.id === decodedId)
        if (!perm) return json({ message: '权限请求已处理或已失效' }, 404)
        const result = await live.submitPermission(row, perm, decision)
        return json({ ok: true, ...(result && typeof result === 'object' ? result : {}) })
      }
      const action = /^\/api\/session\/(ses_cmc[0-9a-f]+)\/(prompt|interrupt|model|agent)$/.exec(route)
      if (action && req.method === 'POST') {
        const [, id, method] = action
        if (method === 'interrupt') {
          const turn = live.running.get(id)
          if (turn) {
            turn.abort()
            return json({ interrupted: true })
          }
          const row = await findRow(id)
          if (!row) return json({ message: '会话不存在' }, 404)
          const result = await live.interrupt?.(row)
          return json(result && typeof result === 'object' ? result : { interrupted: Boolean(result) })
        }
        const row = await findRow(id)
        if (!row) return json({ message: '会话不存在' }, 404)
        if (method === 'agent' || method === 'model') {
          try { return json({ data: await live.choose(row, method, await bodyOf(req, 8192)) }) }
          catch (error) { return json({ message: error.message }, 400) }
        }
        try { return json(await live.prompt(row, await bodyOf(req))) }
        catch (error) { return json({ message: error.message }, 409) }
      }

      const sessionRoute = /^\/api\/session\/(ses_cmc[0-9a-f]+)(?:\/(message|permission|form|inbox|child|view|compact|move|pin))?(?:\/([^/]+))?$/.exec(route)
      if (sessionRoute) {
        const [, id, item, rawId] = sessionRoute
        let decodedId
        if (rawId !== undefined) {
          try { decodedId = decodeURIComponent(rawId) } catch { return json({ message: '无效的标识' }, 400) }
        }
        if (!item) {
          if (req.method === 'GET') {
            const row = await findRow(id)
            if (!row) return json({ message: 'Not found' }, 404)
            const { settings, status } = await api.history(row.thread, 1)
            applySettings(live, row, settings ?? {})
            noteForeignModel(row, settings?.model)
            if (status) row.status = status
            return json({
              ...row.info,
              time: {
                ...sessionTime(row.raw, live.running.has(row.info.id) ? 'running' : row.status),
                ...(row.info.time?.archived !== undefined ? { archived: row.info.time.archived } : {}),
              },
            })
          }
          if (req.method === 'PATCH') {
            const row = await findRow(id)
            if (!row) return json({ message: '会话不存在' }, 404)
            return json(await updateSession(row, await bodyOf(req, 1024 * 1024)))
          }
          if (req.method === 'DELETE') {
            const row = await findRow(id)
            if (!row) return json({ message: '会话不存在' }, 404)
            const result = await gatewayRequest('/api/threads/' + encodeURIComponent(row.thread), undefined, 'DELETE')
            knownRaw.delete(row.thread)
            archivedIds.delete(row.thread)
            rowsById.delete(row.info.id)
            knownRevision++
            invalidate()
            try { await api.unbindSession?.(row.thread) } catch { /* Binding cleanup is best effort after the delete succeeded. */ }
            try { live.forget?.(row.info.id) } catch { /* Observer state for a deleted session is best effort. */ }
            refreshStreams()
            return json(result ?? { ok: true })
          }
          return json({ message: '该操作不适用于当前会话' }, 405)
        }
        const row = await findRow(id)
        if (!row) return json({ message: 'Not found' }, 404)
        if (item === 'message') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          remember(row)
          if (decodedId !== undefined) {
            const message = await historyMessage(api, row, decodedId, live)
            noteForeignModel(row)
            if (message) await prepareTaskLinks(row, [message])
            return message ? json({ data: message }) : json({ message: 'Message not found' }, 404)
          }
          const context = !query.has('cursor') && query.get('order') !== 'asc'
            ? readContext(row).catch(() => ({})) : null
          const page = await historyPage(api, row, query, live)
          noteForeignModel(row)
          await Promise.all([prepareTaskLinks(row, page.data), showNativeContext(row, page, context)])
          if (!query.has('cursor') && !query.has('type') && query.get('order') !== 'asc')
            live.noteHistoryPage(row, page.data)
          return json(page)
        }
        if (item === 'child') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          const page = await childrenList(row, query, null)
          return json({ data: page.data })
        }
        if (item === 'inbox') {
          if (decodedId !== undefined) {
            if (req.method === 'DELETE') {
              const queueID = await live.inbox(row, decodedId)
              const result = await gatewayRequest(
                '/api/threads/' + encodeURIComponent(row.thread) + '/queue/' + encodeURIComponent(queueID),
                undefined, 'DELETE',
              )
              live.queueChanged(row)
              return json(result ?? { ok: true })
            }
            if (req.method === 'PATCH') {
              const input = await bodyOf(req, 8192)
              if (input?.delivery === 'steer') {
                const queueID = await live.inbox(row, decodedId)
                const result = await gatewayRequest(
                  '/api/threads/' + encodeURIComponent(row.thread) + '/queue/' + encodeURIComponent(queueID) + '/steer',
                  undefined, 'POST',
                )
                live.queueChanged(row)
                return json(result ?? { ok: true })
              }
              return json({ ok: true })
            }
            return json({ message: 'Method not allowed' }, 405)
          }
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          return json({ data: live.inbox ? await live.inbox(row) : [] })
        }
        if (item === 'pin') {
          if (req.method !== 'POST') return json({ message: 'Method not allowed' }, 405)
          if (row.agent !== api.harness || row.info.parentID) return json({ message: '请选择当前助手的主会话' }, 400)
          const input = await bodyOf(req, 8192)
          if (typeof input?.pinned !== 'boolean') badRequest('无效的置顶状态')
          return json(await resolvePin(row, input.pinned))
        }
        if (item === 'compact') {
          if (req.method !== 'POST') return json({ message: 'Method not allowed' }, 405)
          const result = await gatewayRequest(
            '/api/threads/' + encodeURIComponent(row.thread) + '/compact', undefined, 'POST',
          )
          return json({ data: result ?? {} })
        }
        if (item === 'view') {
          if (req.method !== 'POST') return json({ message: 'Method not allowed' }, 405)
          const input = await bodyOf(req, 8192)
          const idle = Number(input?.idle)
          if (Number.isFinite(idle) && idle > 0) {
            const completed = timeOf(row.raw.completedAt)
            const reply = await gatewayRequest(
              '/api/threads/' + encodeURIComponent(row.thread) + '/read',
              { completedAt: completed && completed <= idle ? completed : Math.trunc(idle) }, 'POST',
            )
            if (reply.readThrough > 0) live.markViewed(row, reply.readThrough)
          }
          return json({ ok: true })
        }
        if (item === 'move') {
          if (req.method !== 'POST') return json({ message: 'Method not allowed' }, 405)
          const input = await bodyOf(req, 16 * 1024)
          if (typeof input?.directory !== 'string' || !input.directory.trim()) badRequest('缺少目标目录')
          const result = await gatewayRequest(
            '/api/threads/' + encodeURIComponent(row.thread) + '/move',
            { projectPath: input.directory }, 'POST',
          )
          updateKnownThread(row.thread, { projectPath: input.directory })
          return json(result ?? { ok: true })
        }
        if (item === 'form' && decodedId === undefined && req.method === 'GET') {
          live.select(row)
          return json({ data: await live.readForms(row) })
        }
        if (item === 'form' && decodedId !== undefined && req.method === 'DELETE')
          return json({ message: '提问需要作答' }, 409)
        if (item === 'permission' && decodedId === undefined) {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          return json({ data: await live.readPermissions?.(row) ?? [] })
        }
        if (item === 'form') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          return json({ data: [] })
        }
        return json({ message: 'Not found' }, 404)
      }

      if (cmc && req.method !== 'GET') return json({ message: '该操作不适用于当前会话' }, 405)
      if (route === '/api/experimental/job' && req.method === 'GET') {
        const requested = query.get('sessionID') ?? query.get('sessionId')
        if (collaboration && (!requested || nativeId(requested))) return json(await readNative(req.url))
        const targetSid = requested && requested.startsWith('ses_cmc') ? requested
          : lastThread ? sessionId(lastThread) : undefined
        return json({ data: await live.activeJobs(targetSid, findRow) })
      }
      if (!collaboration && req.method === 'GET' && (route === '/api/model' || route === '/api/provider') && foreignBoundModels.size) {
        try {
          const payload = await readNative(req.url)
          const entries = await foreignBoundEntries()
          return json(route === '/api/model' ? supplementModelList(payload, entries) : supplementProviderList(payload, entries))
        } catch { /* Fall through to the native relay below. */ }
      }
      const merge = req.method === 'GET' && ['/api/project', '/api/session', '/api/session/active'].includes(route)
      if (!cmc && !merge) {
        const service = await native.ensure()
        req.headers.authorization = service.auth
        return relay(service, req, res)
      }
      if (route === '/api/project') return json([...(await index()).projects.values()])
      if (route === '/api/session/active') {
        const active = await readNative(req.url)
        const target = active && typeof active === 'object' && active.data && typeof active.data === 'object' && !Array.isArray(active.data)
          ? active.data : {}
        const { sessions } = await index()
        for (const [id, row] of sessions) {
          if (BUSY(row.status) || live.running.has(id)) target[id] = { type: 'running' }
        }
        return json(active && typeof active === 'object' && !Array.isArray(active) && active.data !== undefined
          ? { ...active, data: target } : { data: target })
      }
      if (route === '/api/session') {
        try { return json(await sessionList(req, query)) }
        catch (error) {
          if (!collaboration || query.get('parentID')?.startsWith('ses_cmc') || query.has('cursor')) throw error
          return json(await readNative(req.url))
        }
      }
      return json({ message: 'Not found' }, 404)
    } catch (error) {
      const status = Number(error?.statusCode ?? error?.status)
      if (Number.isInteger(status) && status >= 400 && status <= 599)
        return json({ message: error?.message || '操作失败' }, status)
      json({ message: '无法读取服务数据' }, 502)
    }
  }
  const sockets = new Set()
  function upgrade(req, socket, head) {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    // OpenCode PTYs exchange Basic auth for a single-use ticket before upgrading.
    // Relay the ticket unchanged; only the native service can validate it.
    const ticket = /^\/api\/(?:experimental\/persistent-pty|pty)\/[^/?]+\/connect\?/.test(req.url)
      && new URLSearchParams(req.url.split('?')[1]).get('ticket')
    if ((!authorized(req) && !ticket) || req.url.startsWith('/api/session/ses_cmc')) return socket.destroy()
    void native.ensure().then(service => {
      req.headers.authorization = service.auth
      relay(service, req, socket, head)
    }).catch(() => socket.destroy())
  }
  function matchesCatalog(models) {
    return models?.length && models.every(m =>
      m.providerID === 'cmc-' + api.harness || m.providerID === 'tencent-cmc-' + api.harness)
  }
  let warmed = false
  return {
    harness: api.harness, collaboration,
    async ready() {
      // The CLI serves an empty catalog while its plugins register. Warm it
      // before the desktop takes its first snapshot after a harness switch.
      if (warmed) return
      const until = Date.now() + 10000
      do {
        // CMC registers its providers together after its request hooks. The
        // global plugin list also waits for unrelated OpenCode extensions.
        const { data } = await readNative('/api/model')
        if (collaboration ? data?.length && (await readNative('/api/plugin')).data?.some(
          p => p.id === 'cmc.collaboration' && p.state?.status === 'active') : matchesCatalog(data)) {
          warmed = true
          return
        }
        await new Promise(resolve => setTimeout(resolve, 150))
      } while (Date.now() < until)
      throw Object.assign(new Error(harnesses.get(api.harness) + ' 模型列表未就绪，请重试'), { statusCode: 503 })
    },
    selected: selected?.info.id,
    lastThread: () => lastThread,
    async resume() {
      // Check the parked CLI is alive before retiring the active one.
      const { data } = await readNative('/api/model', 1200)
      if (!matchesCatalog(data)) throw new Error('助手模型目录已失效')
      invalidate()
    },
    resumeSessionId,
    handle, upgrade,
    disconnect() {
      for (const res of responses) res.destroy()
      responses.clear()
      for (const res of streams) res.destroy()
      streams.clear()
      for (const socket of sockets) socket.destroy()
    },
    close() {
      this.disconnect()
      collaboration?.close()
      live.close()
      native.close()
    },
  }
}

async function startBridge() {
  const { values } = parseArgs({ options: { harness: { type: 'string' }, thread: { type: 'string' } } })
  const harness = values.harness || 'codex'
  const api = gateway(harness)
  const bridge = await serve(api, values.thread)
  process.stdin.once('end', () => bridge.close())
  process.stdin.resume()
  process.stdout.write([bridge.url, bridge.password, harness, bridge.selected].filter(Boolean).join('\t') + '\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const timeout = setTimeout(() => {
    process.stdout.write('error\tOpenCode 服务启动超时\n', () => process.exit(1))
  }, 45000)
  try {
    await startBridge()
  } catch (error) {
    process.stdout.write('error\t' + error.message.replace(/[\r\n\t]/g, ' ') + '\n', () => process.exit(1))
  } finally {
    clearTimeout(timeout)
  }
}
