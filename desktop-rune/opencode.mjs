import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { harnesses } from './scope.mjs'
import { spawn } from 'node:child_process'
import { startNative, relay } from './native.mjs'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { liveSessions, bodyOf } from './live.mjs'
import { gateway, modelRef } from './gateway.mjs'
import { observeSessions } from './observer.mjs'
import { handlePanel } from './panel.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const key = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
export const sessionId = id => 'ses_cmc' + key(id)

const BUSY = status => status === 'running' || status === 'waiting_approval'
const MESSAGE_TYPES = new Set([
  'agent-switched', 'model-switched', 'location-switched', 'user', 'synthetic', 'system',
  'skill', 'shell', 'assistant', 'compaction', 'idle',
])

function stripExtended(value) {
  const text = String(value ?? '')
  if (/^\\\\\?\\UNC\\/i.test(text)) return '\\\\' + text.slice(8)
  return text.replace(/^\\\\\?\\/, '')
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
  if (!settings) return
  if (!settings.model) {
    delete row.info.model
    row.info.agent = settings.mode === 'plan' ? 'plan' : 'build'
    return
  }
  live.select(row, settings)
}

function numberMessages(row, data) {
  const occurrences = new Map()
  for (const item of data) {
    const stamp = Number.isFinite(item?.time?.created) ? item.time.created : 0
    const order = occurrences.get(stamp) ?? 0
    occurrences.set(stamp, order + 1)
    item.id = 'msg_' + row.info.id.slice(4) + '_' + stamp.toString(16) + '_' + order.toString(16).padStart(5, '0')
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

  let turns = Math.min(2000, Math.max(12, Math.ceil(limit / 2)))
  let result, messages
  for (;;) {
    const page = await api.history(row.thread, turns)
    result = page
    const data = numberMessages(row, Array.isArray(page.data) ? page.data : [])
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
    const data = numberMessages(row, Array.isArray(page.data) ? page.data : [])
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
export async function serve(api, initialThread) {
  const native = await startNative(api.harness)
  try {
    return await bind(native, api, initialThread)
  } catch (error) {
    native.close()
    throw error
  }
}

async function bind(native, api, initialThread) {
  async function readNative(route) {
    const result = await fetch(native.url.origin + route, {
      headers: { Authorization: native.auth }, redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    if (!result.ok) throw new Error('OpenCode HTTP ' + result.status)
    return result.json()
  }

  const knownRaw = new Map(), archivedIds = new Set(), rowsById = new Map()
  let knownRevision = 0, expires = 0, base = null, snapshot = null, snapshotBase = null, snapshotRevision = -1

  const invalidate = () => { expires = 0 }

  function ingest(threads, archived = false) {
    let changed = false
    for (const thread of threads ?? []) {
      if (!thread || typeof thread.id !== 'string' || !thread.id) continue
      knownRaw.set(thread.id, thread)
      if (archived) archivedIds.add(thread.id)
      else archivedIds.delete(thread.id)
      changed = true
    }
    if (changed) knownRevision++
    return changed
  }

  function buildCatalog(nativeProjects, gatewayProjects, threads) {
    const projects = new Map(), roots = new Map()
    for (const project of nativeProjects ?? []) {
      if (!project || typeof project.id !== 'string' || !project.id) continue
      const copy = { ...project, time: { ...(project.time ?? {}) } }
      projects.set(copy.id, copy)
    }
    const addRoot = (directory, id) => {
      const norm = canonical(directory)
      if (norm && !roots.has(norm)) roots.set(norm, id)
    }
    for (const project of projects.values()) {
      addRoot(project.canonical ?? project.worktree ?? project.path ?? '', project.id)
    }
    for (const project of Array.isArray(gatewayProjects) ? gatewayProjects : []) {
      if (!project) continue
      const directory = project.path ?? project.canonical ?? project.worktree ?? ''
      const norm = canonical(directory)
      if (!norm || roots.has(norm)) continue
      const id = key(norm)
      if (!projects.has(id)) {
        const display = stripExtended(directory)
        projects.set(id, {
          id, name: project.name || baseName(display),
          canonical: display, worktree: display, time: { created: 0, updated: 0 },
        })
        roots.set(norm, id)
      }
    }

    const sessions = new Map(), rowsForThread = new Map()
    for (const thread of threads ?? []) {
      if (!thread || typeof thread.id !== 'string' || !thread.id) continue
      const id = sessionId(thread.id)
      const directory = String(thread.projectPath || '')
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
      const archived = archivedIds.has(thread.id)
      const info = {
        id, projectID, location: { directory },
        title: typeof thread.title === 'string' && thread.title.trim() ? thread.title.trim() : thread.id,
        time: {
          created, updated,
          ...(BUSY(thread.status) ? { busy: updated || created } : { idle: updated || created }),
          ...(archived ? { archived: updated || created } : {}),
        },
        ...(parentThread ? { parentID: sessionId(parentThread) } : {}),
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
      row.pinnedIndex = Number.isFinite(Number(thread.pinnedIndex)) ? Number(thread.pinnedIndex) : -1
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
    throw new Error('CMC 网关接口不可用')
  }

  async function readGatewayProjects() {
    if (typeof api.request !== 'function') return []
    try {
      const sidebar = await api.request('/api/sidebar')
      if (Array.isArray(sidebar?.projects)) return sidebar.projects
      if (Array.isArray(sidebar?.allowedProjects)) return sidebar.allowedProjects
    } catch { /* Project enrichment is best effort; native projects still load. */ }
    try {
      const result = await api.request('/api/projects')
      if (Array.isArray(result?.projects)) return result.projects
    } catch { /* The gateway may not expose the project list projection. */ }
    return []
  }

  async function loadBase() {
    if (base && Date.now() < expires) return base
    expires = Date.now() + 5000
    try {
      const params = new URLSearchParams({ subagents: 'running', limit: '60' })
      if (initialThread) params.set('include', initialThread)
      const [nativeProjects, page, gatewayProjects] = await Promise.all([
        readNative('/api/project'),
        fetchThreadPage(params).catch(error => {
          if (initialThread) throw error
          console.warn('CMC 会话暂时不可用', error.message)
          return { threads: [] }
        }),
        readGatewayProjects(),
      ])
      if (Array.isArray(page?.threads)) ingest(page.threads)
      base = {
        nativeProjects: Array.isArray(nativeProjects) ? nativeProjects : (nativeProjects?.data ?? []),
        gatewayProjects,
      }
      return base
    } catch (error) {
      expires = 0
      throw error
    }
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

  async function findRow(id) {
    let catalog = await index()
    let row = catalog.sessions.get(id) || rowsById.get(id)
    if (row) return row
    if (typeof api.request === 'function') {
      try {
        const archived = await api.request('/api/threads/archived?agent=' + encodeURIComponent(api.harness))
        if (Array.isArray(archived?.threads)) {
          ingest(archived.threads, true)
          catalog = await index()
          row = catalog.sessions.get(id) || rowsById.get(id)
          if (row) return row
        }
      } catch { /* Fall through to the complete active projection. */ }
    }
    try {
      const params = new URLSearchParams({ subagents: 'running' })
      if (initialThread) params.set('include', initialThread)
      const page = await fetchThreadPage(params)
      if (Array.isArray(page?.threads)) {
        ingest(page.threads)
        catalog = await index()
        row = catalog.sessions.get(id) || rowsById.get(id)
      }
    } catch { /* Unknown id. */ }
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
    if (typeof api.request !== 'function') throw new Error('CMC 网关接口不可用')
    return api.request(route, body, {}, undefined, method)
  }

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

  const UNPINNED = Number.MAX_SAFE_INTEGER

  function entryOf(id, info, raw, pinnedRank) {
    return {
      pin: pinnedRank === null || pinnedRank === undefined ? UNPINNED : pinnedRank,
      updated: raw ? timeOf(raw.updatedAt) : timeOf(info?.time?.updated),
      id: raw ? sessionId(raw.id) : info.id,
      info, raw,
    }
  }

  function compareEntries(a, b, order) {
    if (a.pin !== b.pin) return a.pin - b.pin
    if (a.updated !== b.updated) return order === 'asc' ? a.updated - b.updated : b.updated - a.updated
    if (a.id === b.id) return 0
    const id = a.id < b.id ? -1 : 1
    return order === 'asc' ? id : -id
  }

  function anchorEntry(entry) {
    return { pin: entry.pin, updated: entry.updated, id: entry.id }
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
    const historyParams = new URLSearchParams({
      subagents: 'history', parent: parent.thread, limit: String(Math.min(200, limit)),
    })
    if (cursorState?.anchor && direction === 'next' && effectiveOrder === 'desc') {
      const cursor = Buffer.from(JSON.stringify([cursorState.anchor.updatedAt, cursorState.anchor.id])).toString('base64url')
      historyParams.set('cursor', cursor)
    }
    const [runningPage, historyPage] = await Promise.all([
      fetchThreadPage(runningParams),
      fetchThreadPage(historyParams),
    ])
    const runningRows = Array.isArray(runningPage?.threads) ? runningPage.threads : []
    const historyRows = Array.isArray(historyPage?.threads) ? historyPage.threads : []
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
          || !Number.isFinite(decoded.anchor.updated) || !Number.isFinite(decoded.anchor.pin))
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
        ? { pin: UNPINNED, updated: nativeCursorValue.anchor.time, id: nativeCursorValue.anchor.id }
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
    const pinnedOf = thread => {
      const index = Number(thread.pinnedIndex)
      return Number.isFinite(index) && index >= 0 ? index : null
    }

    let cmcRaw = [], cmcHasMore = false, asked = own?.cmcLimit ?? limit
    if (filters.archived === 'true') {
      const result = await gatewayRequest('/api/threads/archived?agent=' + encodeURIComponent(api.harness))
      cmcRaw = Array.isArray(result?.threads) ? result.threads : []
      ingest(cmcRaw, true)
    } else {
      let previousSignature = ''
      for (let attempt = 0; attempt < 6; attempt++) {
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
        const matched = cmcRaw.filter(matchesBase)
        const candidateCount = matched.filter(thread => {
          const entry = entryOf(sessionId(thread.id), null, thread, pinnedOf(thread))
          return !anchor || relativeToAnchor(entry) > 0
        }).length
        if (!cmcHasMore || candidateCount >= limit) break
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
      : own && anchor && anchor.pin !== UNPINNED
        ? '/api/session?' + new URLSearchParams({
          cursor: encodeNativeListCursor(filters, anchor, direction), limit: String(limit),
        }).toString()
        : own && anchor && anchor.pin === UNPINNED
          ? '/api/session?' + new URLSearchParams({
            ...(filters.order && { order: filters.order }),
            ...(filters.search && { search: filters.search }),
            ...(filters.parentID !== null && filters.parentID !== undefined && filters.parentID !== '' && { parentID: String(filters.parentID) }),
            ...(filters.archived === 'true' || filters.archived === 'false' ? { archived: filters.archived } : {}),
            ...(filters.directory ? { directory: filters.directory } : {}),
            ...(!filters.directory && filters.project ? { project: filters.project } : {}),
            ...(!filters.directory && filters.project && filters.subpath ? { subpath: filters.subpath } : {}),
            limit: String(limit),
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
      if (rootOnly && info.parentID) continue
      const entry = entryOf(info.id, info, null, null)
      if (anchor && relativeToAnchor(entry) <= 0) continue
      combined.set(entry.id, entry)
    }
    for (const thread of cmcRaw) {
      if (!matchesBase(thread)) continue
      const row = catalog.rowsForThread.get(thread.id)
      if (!row) continue
      if (row.nativeSessionID && nativeIds.has(row.nativeSessionID)) continue
      const entry = entryOf(row.info.id, row.info, thread, pinnedOf(thread))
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
    if (knownRaw.has(row.thread)) updateKnownThread(row.thread, { pinnedIndex: pinned ? 0 : -1 })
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

  const live = observeSessions(api, liveSessions(api, invalidate), invalidate)

  const first = await index()
  const selected = initialThread ? first.sessions.get(sessionId(initialThread)) : undefined
  if (initialThread && !selected) throw new Error('CMC 会话不存在或不可用')
  if (selected) applySettings(live, selected, (await api.history(selected.thread, 1)).settings)

  const authorized = req => req.headers.authorization === native.auth && req.url.startsWith('/api/')
  const server = http.createServer(async (req, res) => {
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
      if (await handlePanel({ api, req, route, query, json, bodyOf, index, live })) return
      const cmc = route.startsWith('/api/session/ses_cmc') || route.startsWith('/api/cmc/')
      if (route === '/api/event' && req.method === 'GET') return relay(native, req, res, undefined, live.attach)
      if (route === '/api/cmc/harness') {
        if (req.method === 'GET') return json({ current: api.harness, items: [...harnesses].map(([id, label]) => ({ id, label })) })
        if (req.method !== 'POST') return json({ message: 'Method not allowed' }, 405)
        const { id } = await bodyOf(req, 1024)
        if (!harnesses.has(id)) return json({ message: '助手不存在' }, 400)
        if (id !== api.harness) {
          const desktop = spawn(path.join(root, 'dist', 'opencode.exe'), ['--harness', id], {
            detached: true, stdio: 'ignore',
          })
          await once(desktop, 'spawn')
          desktop.unref()
        }
        return json({ ok: true })
      }
      if (route === '/api/cmc/approvals' && req.method === 'GET') {
        const requests = await api.pending()
        const { sessions } = await index()
        return json({ data: requests.map(({ id, threadId, approvalType, title, detail }) => ({
          id, threadId, approvalType, title, detail, session: sessions.get(sessionId(threadId))?.info.title || threadId,
        })) })
      }
      if (route === '/api/cmc/approvals' && req.method === 'POST') {
        try { return json(await api.decide(await bodyOf(req, 1024 * 1024))) }
        catch (error) { return json({ message: error.message }, 409) }
      }
      if (route === '/api/cmc/sessions' && req.method === 'GET') {
        const rows = await completeCmcRows()
        const catalog = await index()
        return json({ data: rows.map(thread => catalog.rowsForThread.get(thread.id)).filter(Boolean).map(row => ({
          id: row.info.id, title: row.info.title, directory: row.info.location.directory,
          agent: row.agent, status: row.status,
        })) })
      }
      const action = /^\/api\/session\/(ses_cmc[0-9a-f]+)\/(prompt|interrupt|model|agent)$/.exec(route)
      if (action && req.method === 'POST') {
        const [, id, method] = action
        if (method === 'interrupt') {
          const turn = live.running.get(id)
          if (!turn) return json({ message: '该任务不在此窗口运行' }, 409)
          turn.abort()
          return json({ interrupted: true })
        }
        const row = await findRow(id)
        if (!row) return json({ message: '会话不存在' }, 404)
        if (method === 'agent' || method === 'model') {
          const choice = await bodyOf(req, 8192)
          if (method === 'agent' && !['plan', 'build'].includes(choice.agent))
            return json({ message: 'CMC 支持 Build 和 Plan' }, 400)
          if (method === 'model' && choice.model?.providerID !== 'cmc-' + row.agent)
            return json({ message: '请使用原助手的 CMC 模型，切换助手请新建会话' }, 400)
          // Desktop sends the same choice with the prompt. Other windows
          // cannot change the selection between these requests.
          return json({ data: {} })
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
            if (settings) applySettings(live, row, settings)
            else {
              delete row.info.model
              row.info.agent = 'build'
            }
            if (status) row.status = status
            const busy = BUSY(status ?? row.status) || live.running.has(row.info.id)
            const created = row.info.time?.created ?? timeOf(row.raw?.createdAt)
            const updated = row.info.time?.updated ?? timeOf(row.raw?.updatedAt)
            const display = settings?.displayModel || settings?.model
            const model = display
              ? modelRef({ model: display, harness: row.agent }, settings.effort)
              : undefined
            if (display) row.info.model = model
            else delete row.info.model
            return json({
              ...row.info,
              agent: settings?.mode === 'plan' ? 'plan' : 'build',
              ...(model ? { model } : {}),
              time: {
                created, updated,
                ...(busy ? { busy: updated } : { idle: updated }),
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
            return json(result ?? { ok: true })
          }
          return json({ message: '该操作不适用于 CMC 会话' }, 405)
        }
        const row = await findRow(id)
        if (!row) return json({ message: 'Not found' }, 404)
        if (item === 'message') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          if (decodedId !== undefined) {
            const message = await historyMessage(api, row, decodedId, live)
            return message ? json({ data: message }) : json({ message: 'Message not found' }, 404)
          }
          return json(await historyPage(api, row, query, live))
        }
        if (item === 'child') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          const page = await childrenList(row, query, null)
          return json({ data: page.data })
        }
        if (item === 'inbox') {
          if (decodedId !== undefined) {
            if (req.method === 'DELETE') {
              const result = await gatewayRequest(
                '/api/threads/' + encodeURIComponent(row.thread) + '/queue/' + encodeURIComponent(decodedId),
                undefined, 'DELETE',
              )
              return json(result ?? { ok: true })
            }
            if (req.method === 'PATCH') {
              const input = await bodyOf(req, 8192)
              if (input?.delivery === 'steer') {
                const result = await gatewayRequest(
                  '/api/threads/' + encodeURIComponent(row.thread) + '/queue/' + encodeURIComponent(decodedId) + '/steer',
                  undefined, 'POST',
                )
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
            await gatewayRequest(
              '/api/threads/' + encodeURIComponent(row.thread) + '/read',
              { completedAt: Math.trunc(idle) }, 'POST',
            )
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
        if (item === 'permission' || item === 'form') {
          if (req.method !== 'GET') return json({ message: 'Method not allowed' }, 405)
          return json({ data: [] })
        }
        return json({ message: 'Not found' }, 404)
      }

      if (cmc && req.method !== 'GET') return json({ message: '该操作不适用于 CMC 会话' }, 405)
      const merge = req.method === 'GET' && ['/api/project', '/api/session', '/api/session/active'].includes(route)
      if (!cmc && !merge) return relay(native, req, res)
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
      if (route === '/api/session') return json(await sessionList(req, query))
      return json({ message: 'Not found' }, 404)
    } catch (error) {
      const status = Number(error?.statusCode ?? error?.status)
      if (Number.isInteger(status) && status >= 400 && status <= 599)
        return json({ message: error?.message || '操作失败' }, status)
      json({ message: '无法读取 CMC 网关' }, 502)
    }
  })
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => {
    // OpenCode PTYs exchange Basic auth for a single-use ticket before upgrading.
    // Relay the ticket unchanged; only the native service can validate it.
    const ticket = /^\/api\/(?:experimental\/persistent-pty|pty)\/[^/?]+\/connect\?/.test(req.url)
      && new URLSearchParams(req.url.split('?')[1]).get('ticket')
    if ((!authorized(req) && !ticket) || req.url.startsWith('/api/session/ses_cmc')) return socket.destroy()
    relay(native, req, socket, head)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    password: native.password, selected: selected?.info.id,
    close() {
      live.close()
      server.close()
      for (const socket of sockets) socket.destroy()
      native.close()
    },
  }
}

async function startBridge() {
  const { values } = parseArgs({ options: { harness: { type: 'string' }, thread: { type: 'string' } } })
  const profile = path.join(root, 'dist', 'profile')
  const last = path.join(profile, 'harness')
  const harness = values.harness || (fs.existsSync(last) ? fs.readFileSync(last, 'utf8').trim() : 'codex')
  const api = gateway(harness)
  const bridge = await serve(api, values.thread)
  process.stdin.once('end', () => bridge.close())
  process.stdin.resume()
  fs.mkdirSync(profile, { recursive: true })
  if (values.harness) fs.writeFileSync(last, harness)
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
