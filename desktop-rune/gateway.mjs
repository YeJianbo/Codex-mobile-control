import { harnesses, modelHarness, ownsModel, ownsThread, sessionId } from './scope.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { readEvents, sendTurn } from './transport.mjs'
import { deferredToolEvents, transcript } from './events.mjs'
export { transcript, toolEvents } from './events.mjs'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { resolveGatewayConfig } from '../desktop/health.js'

const installRoot = path.join(os.homedir(), '.codex', 'tools', 'local-console')

export function attachment(part) {
  const uri = part.uri ?? part.url ?? part.data
  const media = typeof uri === 'string' && /^data:([\w.+-]+\/[\w.+-]+);base64,(.*)$/s.exec(uri)
  const mime = media?.[1] || part.mediaType || part.mime
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new Error('附件类型无效')
  const name = (part.filename || part.name || 'attachment.' + mime.split('/')[1]).slice(0, 160)
  if (uri instanceof Uint8Array) return { name, mime, data: Buffer.from(uri) }
  const encoded = media ? media[2] : uri
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    throw new Error('请直接附加文件内容，无法读取外部链接')
  return { name, mime, data: Buffer.from(encoded, 'base64') }
}

// OpenCode's maker_of reads family before the opaque relay-qualified ID.
export function modelFamily(id) {
  const name = id.split(/::|\//).at(-1).toLowerCase()
  if (name === 'ecnu-max') return 'deepseek-ecnu-max'
  if (name === 'ecnu-plus') return 'qwen-ecnu-plus'
  // The desktop picker recognizes Meta only through its llama prefix.
  if (/^muse(?:-|$)/.test(name)) return 'llama-' + name
  return name
}

export function modelRef(m, effort) {
  const id = m.model.startsWith(m.harness + '::') ? m.model.slice(m.harness.length + 2) : m.model
  // HY has no family rule in the picker. Its provider mark uses the first
  // segment of the provider ID. Keep the harness in the remaining namespace.
  const hy = /(?:^|::|\/)(?:hy\d+|hunyuan)(?:[-.\d]|$)/i.test(id)
  return { id, providerID: (hy ? 'tencent-cmc-' : 'cmc-') + m.harness, ...(effort && { variant: effort }) }
}

export function reasoning(m, variant) {
  const selected = variant && variant !== 'default' ? variant : m.defaultReasoningEffort
  if (!selected) return undefined
  if (selected !== m.defaultReasoningEffort && !m.supportedReasoningEfforts?.some(e => (typeof e === 'string' ? e : e.reasoningEffort) === selected))
    throw new Error('该模型不支持所选推理等级')
  return selected
}

// Catalog rows for one window. A session opened here may belong to another
// harness (e.g. a Pi subagent in a Codex window): only its already-dispatched
// model (bound) joins the window's own rows, so the session can display and
// validate that one real model without foreign models entering the normal
// selection. With no bound (provider registration, main-session picker) the
// result is strictly this window's harness.
export function boundModels(models, harness, bound = '') {
  const own = models.filter(m => m.harness === harness && ownsModel(harness, m.model, bound))
  if (!bound) return own
  const boundHarness = modelHarness(bound)
  const boundId = boundHarness ? bound.slice(boundHarness.length + 2) : bound
  const hit = models.find(m => m.model === bound) ||
    (boundHarness ? models.find(m => m.harness === boundHarness && modelRef(m).id === boundId) : undefined)
  return hit && hit.harness !== harness ? [...own, hit] : own
}

// Display model for a thread: the gateway's resolved actual model, when it
// belongs to the same harness as the thread's configured route. The window
// harness must not veto a cross-harness child thread's own model.
export function displayModelOf(settings, harness) {
  const actual = typeof settings?.actualModel === 'string' ? settings.actualModel.trim() : ''
  if (!actual) return undefined
  if (!actual.includes('::')) {
    const configured = settings.model
    if (modelHarness(configured) && configured.split(/::|\//).at(-1) === actual) return configured
    return actual
  }
  if (ownsModel(harness, actual, settings.model)) return actual
  const actualHarness = modelHarness(actual)
  return actualHarness && actualHarness === modelHarness(settings.model) ? actual : undefined
}

export function gateway(harness) {
  if (!harnesses.has(harness)) throw new Error('未知的 CMC 助手')
  const { config, port, error } = resolveGatewayConfig(installRoot, path.join(os.homedir(), '.codex-mobile-control'))
  if (error) throw new Error(error.detail)
  const tls = config.https?.enabled
  const options = {
    host: '127.0.0.1', port, agent: false,
    ...(tls && { ca: fs.readFileSync(config.https.certPath) }),
    headers: { Accept: 'application/json', ...(config.token && { Authorization: 'Bearer ' + config.token }) },
  }
  const profile = path.join(import.meta.dirname, 'dist', 'profile', harness)
  const permissionFile = path.join(profile, 'new-session-permission')
  // The native provider runs in a different process. Only share the two IDs,
  // so the sidebar can suppress a duplicate without reading private storage.
  const bindingsFile = path.join(profile, 'session-bindings.jsonl')
  const bindings = new Map()
  const eventReads = new Map()
  let bindingSize = 0
  async function bindSession(sessionID, threadID) {
    if (!/^ses_[\w-]+$/.test(sessionID) || !threadID) throw new Error('无法关联 OpenCode 会话')
    await fs.promises.mkdir(profile, { recursive: true })
    await fs.promises.appendFile(bindingsFile, JSON.stringify([threadID, sessionID]) + '\n', { mode: 0o600 })
  }
  async function readBindings() {
    const stat = await fs.promises.stat(bindingsFile).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat) { bindings.clear(); bindingSize = 0; return }
    if (stat.size === bindingSize) return
    const rows = (await fs.promises.readFile(bindingsFile, 'utf8')).split('\n')
    bindings.clear()
    for (const line of rows) {
      if (!line) continue
      try {
        const [threadID, sessionID] = JSON.parse(line)
        if (typeof threadID === 'string' && /^ses_[\w-]+$/.test(sessionID)) bindings.set(threadID, sessionID)
      } catch { /* Ignore an incomplete entry after an interrupted write. */ }
    }
    bindingSize = stat.size
  }
  async function threadForNativeSession(sessionID) {
    await readBindings()
    for (const [threadID, nativeID] of bindings) {
      if (nativeID === sessionID) return threadID
    }
  }
  // Drop one thread's native binding (used after a session delete) so a stale
  // [thread, session] row cannot resurrect the deleted thread in the sidebar.
  async function unbindSession(threadID) {
    if (!threadID) return
    let content
    try { content = await fs.promises.readFile(bindingsFile, 'utf8') }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      bindings.delete(threadID)
      bindingSize = 0
      return
    }
    const kept = []
    for (const line of content.split('\n')) {
      if (!line) continue
      try {
        const [keptThreadID, sessionID] = JSON.parse(line)
        if (keptThreadID !== threadID && typeof keptThreadID === 'string' && /^ses_[\w-]+$/.test(sessionID))
          kept.push(JSON.stringify([keptThreadID, sessionID]))
      } catch { /* Drop an incomplete entry after an interrupted write. */ }
    }
    await fs.promises.mkdir(profile, { recursive: true })
    const tmp = bindingsFile + '.' + randomUUID()
    try {
      await fs.promises.writeFile(tmp, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 })
      await fs.promises.rename(tmp, bindingsFile)
    } catch (error) {
      await fs.promises.unlink(tmp).catch(() => {})
      throw error
    }
    bindings.delete(threadID)
    try { bindingSize = (await fs.promises.stat(bindingsFile)).size }
    catch { bindingSize = 0 }
  }
  const selectionDir = path.join(profile, 'session-settings')
  const selectionPath = id => path.join(selectionDir, createHash('sha256').update(id).digest('hex') + '.json')
  function readSelection(id) {
    try { return JSON.parse(fs.readFileSync(selectionPath(id), 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    return {}
  }
  function saveSelection(id, selection) {
    fs.mkdirSync(selectionDir, { recursive: true })
    const file = selectionPath(id), tmp = file + '.' + randomUUID()
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...readSelection(id), ...selection }), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } finally { fs.rmSync(tmp, { force: true }) }
  }
  const choices = new Set(['inherit', 'ask', 'auto', 'full'])
  async function getPermission() {
    try {
      const value = (await fs.promises.readFile(permissionFile, 'utf8')).trim()
      if (!choices.has(value)) throw new Error('新会话权限配置无效')
      return value
    } catch (error) {
      if (error.code === 'ENOENT') return 'inherit'
      throw error
    }
  }
  async function setPermission(value) {
    if (!choices.has(value)) throw new Error('无效的会话权限')
    await fs.promises.mkdir(path.dirname(permissionFile), { recursive: true })
    const tmp = permissionFile + '.' + randomUUID()
    await fs.promises.writeFile(tmp, value, { mode: 0o600 })
    try { await fs.promises.rename(tmp, permissionFile) }
    catch (error) {
      await fs.promises.unlink(tmp).catch(() => {})
      throw error
    }
    return value
  }
  async function openResponse(route, body, headers = {}, signal, method = body == null ? 'GET' : 'POST') {
    const bytes = body == null ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    const timeout = AbortSignal.timeout(body ? 65000 : 20000)
    return new Promise((resolve, reject) => {
      const req = (tls ? https : http).request({
        ...options, method, path: route,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { ...options.headers, ...(bytes && { 'Content-Type': 'application/json', 'Content-Length': bytes.length }), ...headers },
      }, resolve)
      req.on('error', reject)
      req.end(bytes)
    })
  }
  async function request(route, body, headers = {}, signal, method) {
    const response = await openResponse(route, body, headers, signal, method)
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const message = 'CMC Gateway HTTP ' + response.statusCode
      throw Object.assign(new Error(message), { status: response.statusCode, statusCode: response.statusCode })
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
  }
  // Rune requests media lazily by a 64-hex key. Only issue keys for uploads
  // and history images actually returned in this window's thread pages.
  const media = new Map()
  function linkMedia(thread, events) {
    const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
    function link(file, route) {
      const key = createHash('sha256').update(harness + '\n' + route).digest('hex')
      media.delete(key)
      media.set(key, route)
      if (media.size > 8192) media.delete(media.keys().next().value)
      file.uri = 'media:' + key
      file.mime ||= imageTypes[(file.id ?? file.path ?? file.name).split('.').pop().toLowerCase()] ?? 'application/octet-stream'
    }
    for (const event of events) {
      if (event.type !== 'user.message') continue
      for (const kind of ['images', 'files']) {
        for (const file of event[kind] ?? []) {
          if (/^[\w-]+(?:\.[a-z0-9]+)?$/i.test(file.id)) link(file, '/api/uploads/' + kind + '/' + file.id)
        }
      }
      for (const [i, file] of (event.attachments ?? []).entries()) {
        const route = '/api/threads/' + encodeURIComponent(thread) + '/history-image?eventId=' + encodeURIComponent(event.eventId) + '&index=' + i
        if (event.eventId && file.url === route) link(file, route)
      }
    }
  }
  async function serveMedia(key, req, res) {
    const route = media.get(key)
    if (!route) return false
    const headers = req.headers.range ? { Range: req.headers.range } : {}
    const upstream = await openResponse(route, undefined, headers)
    const out = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }
    for (const field of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
      if (upstream.headers[field]) out[field] = upstream.headers[field]
    }
    res.writeHead(upstream.statusCode, out)
    await pipeline(upstream, res).catch(() => res.destroy())
    return true
  }
  async function threadPage(params, signal) {
    const query = new URLSearchParams(params)
    query.set('agent', harness)
    const [page] = await Promise.all([request('/api/threads?' + query, undefined, {}, signal), readBindings()])
    if (!Array.isArray(page.threads)) throw new Error('会话列表格式错误')
    // Ancestors and linked sessions may belong to another harness.
    return { ...page, threads: page.threads.filter(t => ownsThread(harness, t)).map(t => ({
      ...t, harness, ...(bindings.has(t.id) && { nativeSessionID: bindings.get(t.id) }),
    })) }
  }
  async function threads(project, include) {
    const query = new URLSearchParams({ agent: harness, limit: '60', subagents: 'running' })
    if (project) query.set('project', project)
    if (include) query.set('include', include)
    return (await threadPage(query)).threads
  }
  async function upload(attachments, signal) {
    const images = [], files = []
    for (const { name, mime, data } of attachments ?? []) {
      signal.throwIfAborted()
      if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) {
        if (!data.length || data.length > 5 * 1024 * 1024) throw new Error('图片须在 5 MB 以内')
        images.push(await request('/api/uploads/images', { name, dataUrl: 'data:' + mime + ';base64,' + data.toString('base64') }, {}, signal))
      } else {
        if (files.length >= 8 || !data.length || data.length > 100 * 1024 * 1024) throw new Error('最多 8 个文件，每个文件须在 100 MB 以内')
        files.push(await request('/api/uploads/files', data, {
          'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), 'X-File-Type': mime,
        }, signal))
      }
    }
    signal.throwIfAborted()
    return { images, files }
  }
  const WebSocket = createRequire(new URL('../server/package.json', import.meta.url))('ws')
  function connect(query) {
    const url = (tls ? 'wss' : 'ws') + '://127.0.0.1:' + port + '/ws?' + query
    return new WebSocket(url, { headers: options.headers, ca: options.ca, handshakeTimeout: 10000 })
  }
  // Fetch a single thread without the window harness filter, so a
  // cross-harness child opened in this window can be resolved directly.
  async function threadById(threadId) {
    if (!threadId) return undefined
    const params = new URLSearchParams({ include: threadId, subagents: 'running', limit: '1' })
    const page = await request('/api/threads?' + params)
    const thread = (Array.isArray(page?.threads) ? page.threads : []).find(t => t?.id === threadId)
    if (!thread) return undefined
    await readBindings().catch(() => {})
    return { ...thread, ...(bindings.has(thread.id) && { nativeSessionID: bindings.get(thread.id) }) }
  }
  async function pending(threadId) {
    const { approvals } = await request('/api/approvals' + (threadId ? '?threadId=' + encodeURIComponent(threadId) : ''))
    const open = approvals.filter(a => a.status === 'pending' && (!threadId || a.threadId === threadId))
    if (!open.length) return []
    const ids = [...new Set(open.map(a => a.threadId))]
    const owners = new Set((await threads(undefined, ids.join(','))).map(t => t.id))
    // A cross-harness child visible in this window is filtered out of the
    // owned thread page; when its threadId was asked for explicitly, a direct
    // lookup is enough to keep its pending approvals reachable here.
    if (threadId && !owners.has(threadId)) {
      try { if (await threadById(threadId)) owners.add(threadId) } catch { /* Keep the filtered result. */ }
    }
    return open.filter(a => owners.has(a.threadId))
  }
  const toolDetails = new Map()
  async function loadToolDetails(threadId, events, signal) {
    const deferred = deferredToolEvents(events)
    if (!deferred.length) return events
    const cacheKey = eventId => threadId + '/' + eventId
    const missing = new Set(deferred.map(event => event.eventId)
      .filter(eventId => !toolDetails.has(cacheKey(eventId))))
    // Stored tool details can already be deferred even when the history request
    // uses "full". Recover selected tool inputs and dispatch receipts only.
    const fetchBatch = async ids => {
      try {
        const query = new URLSearchParams({ eventIds: JSON.stringify(ids) })
        const { events } = await request('/api/threads/' + encodeURIComponent(threadId) + '/activity?' + query, undefined, {}, signal)
        for (const event of events) {
          if (!missing.has(event.eventId)) continue
          if (event.type === 'tool.output' && typeof event.text === 'string')
            toolDetails.set(cacheKey(event.eventId), { text: event.text })
          else if (typeof event.detail === 'string')
            toolDetails.set(cacheKey(event.eventId), { detail: event.detail })
        }
      } catch (error) {
        if (error.status !== 404 || ids.length === 1 || signal?.aborted) return
        const mid = Math.ceil(ids.length / 2)
        await Promise.all([fetchBatch(ids.slice(0, mid)), fetchBatch(ids.slice(mid))])
      }
    }
    const ids = [...missing]
    for (let i = 0; i < ids.length && !signal?.aborted; i += 32)
      await fetchBatch(ids.slice(i, i + 32))
    const result = events.map(event => {
      const payload = event.detailsDeferred ? toolDetails.get(cacheKey(event.eventId)) : undefined
      return payload ? { ...event, ...payload } : event
    })
    while (toolDetails.size > 256) toolDetails.delete(toolDetails.keys().next().value)
    return result
  }
  return {
    harness, request, connect, threadPage, threads, threadById, threadForNativeSession, pending, upload, serveMedia, linkMedia, bindSession, unbindSession, getPermission, setPermission, readSelection, saveSelection,
    async decide({ id, threadId, decision, answers }) {
      const item = (await pending(threadId)).find(a => a.id === id && a.threadId === threadId)
      if (!item) throw new Error('该请求已处理或过期')
      const route = '/api/approvals/' + encodeURIComponent(id)
      if (item.approvalType === 'question') {
        const questions = JSON.parse(item.detail).questions
        if (!questions?.length || !questions.every(q => typeof answers?.[q.id] === 'string' && answers[q.id].trim()))
          throw new Error('请回答所有问题')
        return request(route + '/answer', { threadId, answers: Object.fromEntries(questions.map(q => [q.id, { answers: [answers[q.id]] }])) })
      }
      if (!['command', 'file', 'permission', 'desktop'].includes(item.approvalType) || !['accept', 'decline'].includes(decision))
        throw new Error('无效的审批结果')
      return request(route + '/resolve', { decision })
    },
    async turn(input) {
      if (!ownsModel(harness, input.model, input.threadId ? input.model : ''))
        throw new Error('该模型不属于当前助手')
      const { images, files } = await upload(input.attachments, input.signal)
      const permission = input.threadId ? undefined : await getPermission()
      return sendTurn(connect, {
        ...input, images, files, permission: permission === 'inherit' ? undefined : permission,
      }, request)
    },
    async models(bound = '') {
      // Provider registration is a one-time snapshot. A cold gateway may
      // still be discovering this harness when the partial catalog arrives.
      const route = '/api/models?agents=all&partial=1'
      let catalog = await request(route)
      const deadline = Date.now() + 5000
      // A background refresh can be pending even with a usable local catalog.
      while (catalog.pending?.includes(harness) && !boundModels(catalog.models, harness).length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 300))
        catalog = await request(route)
      }
      const { models, backends } = catalog
      const capabilities = new Map(backends?.map(b => [b.agent, b]))
      return boundModels(models, harness, bound).map(m => {
        const backend = capabilities.get(m.harness)
        return { ...m, inputModalities: m.inputModalities ?? (backend?.supportsImages ? ['text', 'image'] : ['text']),
          supportsPlanMode: backend?.supportsPlanMode }
      })
    },
    async history(id, turns = 12, signal) {
      // Reconnect and tab selection request the same tail concurrently. Share
      // only the wire read; projection mutates messages and must stay local.
      const key = id + '/' + turns
      let read = signal ? undefined : eventReads.get(key)
      if (!read) {
        read = readEvents(request, id, turns, signal)
        if (!signal) {
          eventReads.set(key, read)
          const clear = () => eventReads.delete(key)
          read.then(clear, clear)
        }
      }
      const { events, hasMore, settings, status } = await read
      if (!Array.isArray(events)) throw new Error('历史记录格式错误')
      linkMedia(id, events)
      // Actual model IDs can be unqualified (e.g. a relay's resolved model).
      // Preserve the configured route for the next submission.
      const displayModel = displayModelOf(settings, harness)
      if (displayModel) settings.displayModel = displayModel
      return { ...transcript(await loadToolDetails(id, events, signal), sessionId(id)), hasMore, settings, status }
    },
  }
}

