import { harnesses, ownsModel, ownsThread } from './scope.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { readEvents, sendTurn } from './transport.mjs'
import { transcript } from './events.mjs'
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

export function modelRef(m, effort) {
  const id = m.model.startsWith(m.harness + '::') ? m.model.slice(m.harness.length + 2) : m.model
  return { id, providerID: 'cmc-' + m.harness, ...(effort && { variant: effort }) }
}

export function reasoning(m, variant) {
  const selected = variant && variant !== 'default' ? variant : m.defaultReasoningEffort
  if (!selected) return undefined
  if (selected !== m.defaultReasoningEffort && !m.supportedReasoningEfforts?.some(e => e.reasoningEffort === selected))
    throw new Error('该模型不支持所选推理等级')
  return selected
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
  async function threadPage(params) {
    const query = new URLSearchParams(params)
    query.set('agent', harness)
    const [page] = await Promise.all([request('/api/threads?' + query), readBindings()])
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
  async function pending(threadId) {
    const { approvals } = await request('/api/approvals' + (threadId ? '?threadId=' + encodeURIComponent(threadId) : ''))
    const open = approvals.filter(a => a.status === 'pending' && (!threadId || a.threadId === threadId))
    if (!open.length) return []
    const ids = [...new Set(open.map(a => a.threadId))]
    const owners = new Set((await threads(undefined, ids.join(','))).map(t => t.id))
    return open.filter(a => owners.has(a.threadId))
  }
  return {
    harness, request, connect, threadPage, threads, pending, upload, serveMedia, bindSession, getPermission, setPermission,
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
      const { models, backends } = await request('/api/models?agents=all&partial=1')
      const capabilities = new Map(backends?.map(b => [b.agent, b]))
      return models.filter(m => m.harness === harness && ownsModel(harness, m.model, bound)).map(m => {
        const backend = capabilities.get(m.harness)
        return { ...m, inputModalities: m.inputModalities ?? (backend?.supportsImages ? ['text', 'image'] : ['text']),
          supportsPlanMode: backend?.supportsPlanMode }
      })
    },
    async history(id, turns = 12) {
      const { events, hasMore, settings, status } = await readEvents(request, id, turns)
      if (!Array.isArray(events)) throw new Error('历史记录格式错误')
      linkMedia(id, events)
      // Actual model IDs can be unqualified (e.g. a relay's resolved model).
      // Preserve the configured route for the next submission.
      const actual = settings?.actualModel?.trim()
      if (actual && (!actual.includes('::') || ownsModel(harness, actual, settings.model)))
        settings.displayModel = actual
      return { ...transcript(events), hasMore, settings, status }
    },
  }
}

