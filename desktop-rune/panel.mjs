// CM C panel routes. Every upstream request is built from a verified CMC
// session's gateway thread id and a fixed internal route.
import { ownsThread, sessionId } from './scope.mjs'

const CHOICES = new Set(['inherit', 'ask', 'auto', 'full'])
const RANGES = new Set(['today', 'week', 'month', 'year'])

const STATS_SOURCES = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  antigravity: 'agy',
  'agy-desktop': 'agy',
  deepseek: 'deepseek',
  hermes: 'hermes',
  opencode: 'opencode',
  pi: 'pi',
  zcode: 'zcode',
  grok: 'grok',
})

const QUOTA_SOURCES = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  antigravity: 'agy',
  'agy-desktop': 'agy',
  deepseek: 'deepseek',
  hermes: 'hermes',
  opencode: 'opencode',
  pi: 'pi',
  zcode: 'zcode',
  grok: 'grok',
})

const LIMIT_MAX = 100
const MAX_CURSOR = 512
const MAX_DETAIL_PAGES = 5

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null
const str = (value, max = 300) => typeof value === 'string' ? value.slice(0, max) : ''
const clean = (value, max = 300) => str(value, max).trim()
const num = value => typeof value === 'number' && Number.isFinite(value) ? value : null
const nonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null

function normalizeQuery(query, req) {
  if (query && typeof query.get === 'function') return query
  const params = new URLSearchParams()
  if (query && typeof query === 'object') {
    for (const [key, raw] of Object.entries(query)) {
      if (raw == null) continue
      if (Array.isArray(raw)) {
        for (const value of raw) if (value != null) params.append(key, String(value))
      } else {
        params.set(key, String(raw))
      }
    }
    return params
  }
  if (req && typeof req.url === 'string') {
    try { return new URL(req.url, 'http://localhost').searchParams } catch { /* fall through */ }
  }
  return params
}

function qText(params, name, max = 512) {
  const value = params.get(name)
  if (typeof value !== 'string' || !value || value.length > max) return ''
  return /[\x00-\x1f\x7f]/.test(value) ? '' : value
}

function qLimit(params, fallback = 50) {
  const raw = params.get('limit')
  if (raw == null || raw === '') return fallback
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 && value <= LIMIT_MAX ? value : null
}

function qCursor(params) {
  const raw = params.get('cursor')
  if (raw == null || raw === '') return ''
  if (typeof raw !== 'string' || raw.length > MAX_CURSOR || !/^[A-Za-z0-9_-]+$/.test(raw)) return null
  return raw
}

function upstreamStatus(error) {
  const status = Number(error && (error.status ?? error.statusCode))
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0
}

function upstreamMessage(error, fallback) {
  if (upstreamStatus(error)) return `${fallback}（HTTP ${upstreamStatus(error)}）`
  return fallback
}

function failUpstream(json, error, fallback) {
  return json({ message: upstreamMessage(error, fallback) }, 502)
}

function badRequest(json, message) {
  return json({ message }, 400)
}

function parentThreadIdOfRow(row) {
  if (!row || typeof row !== 'object') return ''
  const direct = row.parentThreadId || row.subagent?.parentThreadId
    || row.raw?.parentThreadId || row.raw?.subagent?.parentThreadId
  return typeof direct === 'string' ? direct : ''
}

const HUDDLE_CHILD_REASON = '子会话不支持发起 Huddle，请回到父会话'

function huddleChildSessionId(row) {
  const parentThreadId = parentThreadIdOfRow(row)
  return parentThreadId ? sessionId(parentThreadId) : null
}

// A cross-harness child may be opened from this window when its ancestry
// leads back to a session of the window harness, or when the row itself is
// already in this window's directory. Standalone foreign roots stay hidden.
async function verifiedCrossChild(api, index, catalog, row, findRow) {
  let cat = catalog
  const loadCatalog = async () => {
    if (!cat && index) {
      try { cat = await index() } catch { cat = null }
    }
    return cat
  }
  const parentThreadId = parentThreadIdOfRow(row)
  if (!parentThreadId) {
    const loaded = await loadCatalog()
    return Boolean(loaded?.rowsForThread?.get?.(row.thread) === row
      || loaded?.sessions?.get?.(row.info?.id) === row)
  }
  const seen = new Set([row.thread])
  let currentParentId = parentThreadId
  for (let depth = 0; depth < 32 && currentParentId && !seen.has(currentParentId); depth++) {
    seen.add(currentParentId)
    let prow = null
    try {
      const loaded = await loadCatalog()
      prow = loaded?.rowsForThread?.get?.(currentParentId) || null
      if (!prow && findRow) prow = await findRow(sessionId(currentParentId))
    } catch { prow = null }
    if (!prow) {
      if (typeof api?.threadById === 'function') {
        try {
          const raw = await api.threadById(currentParentId)
          if (raw) {
            const next = parentThreadIdOfRow(raw)
            if (!next) return ownsThread(api.harness, raw)
            currentParentId = next
            continue
          }
        } catch { /* Fall through to the directory-membership check. */ }
      }
      // The verified directory row names this parent; the bridge only
      // directories threads belonging to (or descended from) this window.
      return true
    }
    const next = parentThreadIdOfRow(prow)
    if (!next) return !prow.agent || prow.agent === api.harness
      || ownsThread(api.harness, prow.raw || { id: prow.thread, harness: prow.agent })
    currentParentId = next
  }
  return false
}

async function resolveSession(api, index, rawId, findRow) {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!/^ses_cmc[0-9a-f]{1,64}$/.test(id)) return { status: 400, message: '缺少或无效的会话标识' }
  let catalog, row
  try {
    if (findRow) row = await findRow(id)
    else {
      catalog = await index()
      row = catalog?.sessions?.get(id)
    }
  } catch { return { status: 502, message: '无法读取会话列表' } }
  if (!row || typeof row.thread !== 'string' || !row.thread) return { status: 404, message: '会话不存在或已更新，请刷新' }
  if (api && typeof api.harness === 'string' && row.agent && row.agent !== api.harness) {
    if (!(await verifiedCrossChild(api, index, catalog, row, findRow))) {
      return { status: 404, message: '会话不存在或已更新，请刷新' }
    }
  }
  return { status: 200, row, thread: row.thread, harness: row.agent || api.harness, catalog }
}

function sessionMap(catalog) {
  const map = new Map()
  const sessions = catalog && catalog.sessions
  if (!sessions || typeof sessions.values !== 'function') return map
  for (const row of sessions.values()) {
    if (row && typeof row.thread === 'string' && row.thread) map.set(row.thread, row)
  }
  return map
}

function normalizeTokens(raw) {
  const value = object(raw)
  if (!value) return null
  const fields = ['input', 'cached', 'cacheWrite', 'output', 'reasoning', 'total']
  const tokens = {}
  let any = false
  for (const field of fields) {
    const n = nonNeg(value[field])
    tokens[field] = n
    if (n !== null) any = true
  }
  const contextState = clean(value.contextState, 32) || null
  const rawContext = Object.prototype.hasOwnProperty.call(value, 'context') ? value.context : value.last
  const context = contextState === 'awaiting_usage' ? null : nonNeg(rawContext)
  const contextWindow = nonNeg(value.contextWindow)
  if (context !== null || contextWindow !== null || contextState !== null) any = true
  if (!any) return null
  const directPercent = nonNeg(value.contextPercent)
  tokens.records = nonNeg(value.records)
  tokens.context = context
  tokens.contextWindow = contextWindow
  tokens.contextState = contextState
  tokens.contextPercent = directPercent !== null
    ? directPercent
    : context !== null && contextWindow !== null && contextWindow > 0
      ? (context / contextWindow) * 100
      : null
  tokens.updatedAt = str(value.updatedAt, 64) || null
  return tokens
}

function normalizeCost(raw) {
  const value = object(raw)
  if (!value) return null
  const usd = nonNeg(value.usd)
  const cny = nonNeg(value.cny)
  const credits = nonNeg(value.credits)
  const includedRecords = nonNeg(value.includedRecords)
  const unpricedRecords = nonNeg(value.unpricedRecords)
  const partialRecords = nonNeg(value.partialRecords)
  const actualUsd = nonNeg(value.actualUsd)
  const estimatedUsd = nonNeg(value.estimatedUsd)
  if ([usd, cny, credits].every(item => item === null) &&
      includedRecords === null && unpricedRecords === null) return null
  return {
    usd, cny, credits, actualUsd, estimatedUsd, includedRecords, unpricedRecords, partialRecords,
    basis: str(value.basis, 32) || null,
    priceDate: str(value.priceDate, 32) || null,
    currency: str(value.currency, 16) || null,
  }
}

function normalizeModels(raw) {
  if (!Array.isArray(raw)) return []
  const rows = []
  for (const item of raw.slice(0, 60)) {
    const row = object(item)
    if (!row) continue
    const id = clean(row.id, 300) || clean(row.model, 300)
    if (!id) continue
    rows.push({
      id,
      provider: clean(row.provider, 120) || null,
      tokens: normalizeTokens(row),
      records: nonNeg(row.records),
      cost: normalizeCost(row),
    })
  }
  return rows
}

function normalizeQuotaWindow(raw) {
  const row = object(raw)
  if (!row) return null
  const direct = percent(row.remainingPercent)
  const usedPercent = percent(row.usedPercent ?? row.used_percent)
  const remaining = direct !== null ? direct : usedPercent === null ? null : 100 - usedPercent
  const used = nonNeg(row.used)
  const limit = nonNeg(row.limit)
  if (remaining === null && used === null && limit === null) return null
  return {
    key: clean(row.key ?? row.poolId, 200) || null,
    label: clean(row.label ?? row.name, 120) || '额度',
    remainingPercent: remaining,
    used,
    limit,
    unit: clean(row.unit, 24) || null,
    resetsAt: str(row.resetsAt ?? row.reset_at ?? row.resets_at, 64) || null,
    durationMins: nonNeg(row.durationMins),
  }
}

function normalizeQuotaBalance(account) {
  const balance = object(account.balance)
  if (balance) {
    const amount = nonNeg(balance.amount)
    const unlimited = typeof balance.unlimited === 'boolean' ? balance.unlimited : null
    if (amount === null && unlimited !== true) return null
    return {
      amount,
      unit: clean(balance.unit, 16) || null,
      unlimited,
      updatedAt: str(balance.updatedAt, 64) || null,
    }
  }
  const explicit = object(account.credits)
  if (explicit) {
    const amount = nonNeg(explicit.balance ?? explicit.amount)
    const unlimited = typeof explicit.unlimited === 'boolean' ? explicit.unlimited : null
    if (amount === null && unlimited !== true) return null
    return {
      amount,
      unit: clean(explicit.unit, 16) || 'credits',
      unlimited,
      updatedAt: str(explicit.updatedAt ?? account.creditsUpdatedAt, 64) || null,
    }
  }
  const credits = nonNeg(account.credits)
  if (credits !== null) {
    return {
      amount: credits,
      unit: 'credits',
      unlimited: typeof account.unlimited === 'boolean' ? account.unlimited : null,
      updatedAt: str(account.creditsUpdatedAt, 64) || null,
    }
  }
  return null
}

function normalizeQuotaAccount(raw) {
  const row = object(raw)
  if (!row) return null
  const windows = Array.isArray(row.windows) ? row.windows.map(normalizeQuotaWindow).filter(Boolean) : []
  const balance = normalizeQuotaBalance(row)
  const rawTargets = Array.isArray(row.activeTargets) ? row.activeTargets : Array.isArray(row.targets) ? row.targets : []
  const targets = rawTargets.filter(item => typeof item === 'string').slice(0, 8)
  const status = clean(row.status, 24) || (row.stale === true ? 'stale' : 'fresh')
  return {
    accountId: clean(row.accountId ?? row.id, 200) || null,
    label: clean(row.accountLabel ?? row.label ?? row.name ?? row.email, 200) || null,
    plan: clean(row.plan, 100) || null,
    active: row.active === true || row.desktopActive === true || targets.length > 0,
    status,
    error: clean(row.error ?? row.reason, 200) || null,
    updatedAt: str(row.updatedAt, 64) || null,
    windows,
    balance,
  }
}

function normalizeQuotaSource(raw) {
  const row = object(raw)
  if (!row) return null
  const source = clean(row.sourceId ?? row.source, 64)
  if (!source) return null
  const accounts = Array.isArray(row.accounts) ? row.accounts.map(normalizeQuotaAccount).filter(Boolean).slice(0, 20) : []
  if (source === 'opencode') {
    for (const account of accounts) {
      account.windows = account.windows
        .filter(window => window.key?.split(':').includes('monthly'))
        .map(window => ({ ...window, label: '月限额' }))
      account.balance = null
    }
  }
  const status = clean(row.status, 24) ||
    (accounts.some(item => item.status === 'fresh') ? 'fresh'
      : accounts.some(item => item.status === 'stale') ? 'stale'
        : accounts.length ? 'collecting' : 'unsupported')
  return {
    source,
    label: clean(row.label, 80) || source,
    status,
    refreshing: row.refreshing === true,
    updatedAt: str(row.updatedAt, 64) || null,
    error: clean(row.error, 200) || null,
    accounts,
  }
}

function mergeQuotaSources(target, rawList) {
  for (const raw of Array.isArray(rawList) ? rawList.slice(0, 24) : []) {
    const next = normalizeQuotaSource(raw)
    if (!next) continue
    const previous = target.get(next.source)
    if (!previous) {
      target.set(next.source, next)
      continue
    }
    const accounts = new Map(previous.accounts.map(account => [account.accountId || account.label || '', account]))
    for (const account of next.accounts) {
      const key = account.accountId || account.label || ''
      const existing = accounts.get(key)
      if (!existing || (!existing.windows.length && account.windows.length)) accounts.set(key, account)
    }
    previous.accounts = [...accounts.values()]
    if (!previous.error && next.error) previous.error = next.error
    if (previous.status !== 'fresh' && next.status === 'fresh') previous.status = 'fresh'
    if (!previous.updatedAt && next.updatedAt) previous.updatedAt = next.updatedAt
  }
}

function subagentFields(row) {
  const thread = object(row) || {}
  const sub = object(thread.subagent) || {}
  return {
    parentThreadId: clean(sub.parentThreadId ?? thread.parentThreadId, 256) || null,
    role: clean(sub.role, 80) || null,
    nickname: clean(sub.nickname, 120) || null,
    task: clean(sub.task, 500) || null,
    model: clean(sub.model ?? thread.model, 240) || null,
    effort: clean(sub.effort, 80) || null,
    harness: clean(sub.harness ?? thread.harness, 40) || null,
  }
}

function normalizeGoal(raw) {
  const goal = object(raw)
  if (!goal) return null
  const status = clean(goal.status, 32)
  const objective = clean(goal.objective, 500)
  if (!status && !objective) return null
  return {
    status: status || null,
    objective: objective || null,
    tokensUsed: nonNeg(goal.tokensUsed),
    tokenBudget: nonNeg(goal.tokenBudget),
  }
}

function normalizeSubagentRow(raw, sessionsByThread) {
  const row = object(raw)
  if (!row) return null
  const id = clean(row.id, 256)
  if (!id) return null
  const fields = subagentFields(row)
  const title = clean(row.title, 300) || fields.task || fields.nickname || id
  const status = clean(row.status, 32) || null
  const goal = normalizeGoal(row.goal)
  return {
    id,
    title,
    status,
    active: Boolean(status === 'running' || (goal && goal.status === 'active')),
    harness: clean(row.harness, 40) || fields.harness || null,
    role: fields.role,
    nickname: fields.nickname,
    task: fields.task,
    model: fields.model,
    effort: fields.effort,
    parentThreadId: fields.parentThreadId,
    updatedAt: str(row.updatedAt, 64) || null,
    createdAt: str(row.createdAt, 64) || null,
    goal,
    sessionId: sessionsByThread && sessionsByThread.get(id)?.info?.id || null,
  }
}

function parentThreadOf(row) {
  if (!row || typeof row !== 'object') return ''
  if (typeof row.parentThreadId === 'string' && row.parentThreadId) return row.parentThreadId
  if (row.subagent && typeof row.subagent.parentThreadId === 'string') return row.subagent.parentThreadId
  return ''
}

function collectDescendantRows(rows, rootThread) {
  const byId = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row)
  }
  const descendants = []
  for (const row of byId.values()) {
    if (row.id === rootThread) continue
    let current = row
    const seen = new Set([row.id])
    for (let depth = 0; depth < 32; depth++) {
      const parent = parentThreadOf(current)
      if (!parent || seen.has(parent)) break
      if (parent === rootThread) {
        descendants.push(row)
        break
      }
      seen.add(parent)
      current = byId.get(parent)
      if (!current) break
    }
  }
  return descendants
}

async function fetchRunningRows(api, rootThread, sessionsByThread) {
  const params = new URLSearchParams({ subagents: 'running', limit: '200', include: rootThread })
  const raw = await api.request(`/api/threads?${params}`)
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.threads)) throw new Error('无效的子代理列表')
  return collectDescendantRows(raw.threads, rootThread)
    .map(row => normalizeSubagentRow(row, sessionsByThread))
    .filter(Boolean)
}

async function fetchHistoryPage(api, rootThread, limit, cursor, sessionsByThread) {
  const params = new URLSearchParams({ subagents: 'history', parent: rootThread, limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  const raw = await api.request(`/api/threads?${params}`)
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.threads)) throw new Error('无效的子代理历史')
  return {
    threads: raw.threads.map(row => normalizeSubagentRow(row, sessionsByThread)).filter(Boolean),
    nextCursor: typeof raw.nextCursor === 'string' && raw.nextCursor ? raw.nextCursor.slice(0, MAX_CURSOR) : null,
  }
}

async function handlePermission({ api, method, req, json, bodyOf }) {
  if (!api || typeof api.getPermission !== 'function' || typeof api.setPermission !== 'function') {
    return json({ message: '网关不支持新会话权限设置' }, 501)
  }
  if (method === 'GET') {
    let value
    try { value = await api.getPermission() } catch { return json({ message: '无法读取新会话权限' }, 502) }
    if (!CHOICES.has(value)) return json({ message: '网关返回了无效的新会话权限' }, 502)
    return json({ value })
  }
  let body
  try { body = await bodyOf(req, 4096) } catch { return badRequest(json, '请求内容无效') }
  const value = object(body)?.value
  if (typeof value !== 'string' || !CHOICES.has(value)) return badRequest(json, '无效的新会话权限')
  try { await api.setPermission(value) } catch { return json({ message: '无法保存新会话权限' }, 502) }
  return json({ ok: true, value })
}

async function handleHuddleSettings({ api, method, req, json, bodyOf }) {
  let body
  if (method === 'POST') {
    try { body = await bodyOf(req, 4096) } catch { return badRequest(json, '请求内容无效') }
    if (!object(body) || !Object.keys(body).length || !Object.keys(body).every(key =>
      key === 'autoRead' ? typeof body[key] === 'boolean' :
        ['tellWakeThreshold','mergeDelayMs','askReminderSeconds','askTtlHours'].includes(key) && Number.isInteger(body[key])))
      return badRequest(json, 'Huddle 设置无效')
  }
  try { return json(await api.request('/api/mobile-management/huddle/settings', body)) }
  catch (error) {
    if (error.status === 403) return json({ message: '需要管理员权限' }, 403)
    if (error.status === 400) return badRequest(json, '请检查设置范围')
    throw error
  }
}

async function handleHuddleContacts({ api, query, json, index }) {
  const resolved = await resolveSession(api, index, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const childParentSessionId = huddleChildSessionId(resolved.row)
  if (childParentSessionId) {
    return json({ peers: [], nextCursor: null, readOnlyReason: HUDDLE_CHILD_REASON, parentSessionId: childParentSessionId })
  }
  const limit = qLimit(query, 50)
  if (limit === null) return badRequest(json, 'limit 无效')
  const cursor = qCursor(query)
  if (cursor === null) return badRequest(json, 'cursor 无效')
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  let raw
  try { raw = await api.request(`/api/threads/${encodeURIComponent(resolved.thread)}/huddle/conversations?${params}`) }
  catch (error) { return failUpstream(json, error, '无法读取 Huddle 联系人') }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.peers)) {
    return json({ message: '网关返回了无效的 Huddle 联系人数据' }, 502)
  }
  const peers = []
  const seen = new Set()
  for (const item of raw.peers.slice(0, limit)) {
    const row = object(item)
    if (!row) continue
    const peerId = clean(row.peerId, 512)
    if (!peerId || seen.has(peerId)) continue
    seen.add(peerId)
    peers.push({
      peerId,
      name: clean(row.name, 300),
      preview: clean(row.preview, 300),
      createdAt: str(row.createdAt, 64),
      count: nonNeg(row.count) ?? 0,
    })
  }
  const result = { peers }
  if (typeof raw.nextCursor === 'string' && raw.nextCursor) result.nextCursor = raw.nextCursor.slice(0, MAX_CURSOR)
  return json(result)
}

async function handleHuddleTargets({ api, query, json, index }) {
  const resolved = await resolveSession(api, index, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const childParentSessionId = huddleChildSessionId(resolved.row)
  if (childParentSessionId) {
    return json({ message: HUDDLE_CHILD_REASON, parentSessionId: childParentSessionId }, 403)
  }
  try {
    const result = await api.request(`/api/threads/${encodeURIComponent(resolved.thread)}/huddle/targets`)
    if (!Array.isArray(result?.peers)) return json({ message: '网关未返回可联系的会话' }, 502)
    const peers = result.peers.slice(0, 100).flatMap(row => {
      const peerId = clean(row?.peerId, 512)
      return peerId ? [{ peerId, name: clean(row.name, 300) || peerId }] : []
    })
    return json({ peers })
  } catch (error) { return failUpstream(json, error, '无法读取可联系的会话') }
}

const HUDDLE_KINDS = new Set(['tell', 'ask', 'reply'])
const HUDDLE_SEND_KEYS = new Set(['peerId', 'kind', 'text', 'replyTo', 'clientRequestId'])
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/

function huddleOptionalFields(row) {
  const deliveryMode = clean(row.deliveryMode, 32)
  const error = clean(row.error, 300)
  const wakePolicy = clean(row.wakePolicy, 32)
  const threshold = row.tellWakeThreshold
  let deliveryHint = ''
  if (row.autoWake === false) deliveryHint = '不会自动唤醒'
  else if (wakePolicy === 'threshold' && Number.isInteger(threshold) && threshold > 0)
    deliveryHint = `累计 ${threshold} 条告知后，空闲时合并唤醒`
  else if (wakePolicy === 'whenIdle') deliveryHint = '空闲时合并唤醒'
  else if (wakePolicy === 'replyToAsk') deliveryHint = '回复有效询问时，空闲后可唤醒'
  return {
    ...(typeof row.autoWake === 'boolean' ? { autoWake: row.autoWake } : {}),
    ...(deliveryHint ? { deliveryHint } : {}),
    ...(deliveryMode ? { deliveryMode } : {}),
    ...(wakePolicy ? { wakePolicy } : {}),
    ...(error ? { error } : {}),
  }
}

function normalizeHuddleDelivery(raw) {
  const outer = object(raw)
  if (!outer) return null
  const record = object(outer.message)
  if (!record) return null
  const id = clean(record.messageId ?? record.id, 200)
  const state = clean(record.state, 32)
  const deliveryState = clean(record.deliveryState, 32) || state
  const kind = record.kind
  const replyTo = clean(record.replyTo, 256)
  const text = str(record.text, 20000)
  const createdAt = str(record.createdAt, 64)
  if (!id || !deliveryState || record.direction !== 'outgoing' || !HUDDLE_KINDS.has(kind) || !text.trim() || !createdAt) return null
  const optional = huddleOptionalFields(record)
  const topAutoWake = typeof outer.autoWake === 'boolean' ? outer.autoWake : undefined
  const autoWake = optional.autoWake ?? topAutoWake
  const message = {
    id,
    direction: record.direction,
    text,
    createdAt,
    kind,
    state,
    deliveryState,
    ...(replyTo ? { replyTo } : {}),
    ...optional,
    ...(autoWake === undefined ? {} : { autoWake }),
  }
  return {
    message,
    duplicate: outer.duplicate === true || record.duplicate === true,
    autoWake: autoWake === undefined ? null : autoWake,
  }
}

async function handleHuddleMessageList({ api, query, json, index }) {
  const resolved = await resolveSession(api, index, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const childParentSessionId = huddleChildSessionId(resolved.row)
  if (childParentSessionId) {
    return json({ messages: [], nextCursor: null, readOnlyReason: HUDDLE_CHILD_REASON, parentSessionId: childParentSessionId })
  }
  const peerId = clean(query.get('peer'), 512)
  if (!peerId) return badRequest(json, '缺少或无效的联系人')
  const limit = qLimit(query, 50)
  if (limit === null) return badRequest(json, 'limit 无效')
  const cursor = qCursor(query)
  if (cursor === null) return badRequest(json, 'cursor 无效')
  const params = new URLSearchParams({ peerId, limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  let raw
  try { raw = await api.request(`/api/threads/${encodeURIComponent(resolved.thread)}/huddle/conversations?${params}`) }
  catch (error) { return failUpstream(json, error, '无法读取 Huddle 消息') }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.messages)) {
    return json({ message: '网关返回了无效的 Huddle 消息数据' }, 502)
  }
  const messages = []
  const seen = new Set()
  for (const item of raw.messages.slice(-limit)) {
    const row = object(item)
    if (!row) continue
    const id = clean(row.id, 200)
    if (!id || seen.has(id)) continue
    if (row.direction !== 'outgoing' && row.direction !== 'incoming') continue
    seen.add(id)
    const replyTo = clean(row.replyTo, 256)
    messages.push({
      id,
      direction: row.direction,
      text: str(row.text, 20000),
      createdAt: str(row.createdAt, 64),
      kind: ['ask', 'reply', 'tell'].includes(row.kind) ? row.kind : '',
      state: clean(row.state, 32),
      deliveryState: clean(row.deliveryState, 32),
      ...(replyTo ? { replyTo } : {}),
      ...huddleOptionalFields(row),
    })
  }
  const result = { messages }
  if (typeof raw.nextCursor === 'string' && raw.nextCursor) result.nextCursor = raw.nextCursor.slice(0, MAX_CURSOR)
  return json(result)
}

async function handleHuddleSend({ api, req, query, json, bodyOf, index }) {
  const resolved = await resolveSession(api, index, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const childParentSessionId = huddleChildSessionId(resolved.row)
  if (childParentSessionId) {
    return json({ message: HUDDLE_CHILD_REASON, parentSessionId: childParentSessionId }, 403)
  }
  let body
  try { body = await bodyOf(req, 128 * 1024) } catch { return badRequest(json, '请求内容无效') }
  const input = object(body)
  if (!input || !Object.keys(input).every(key => HUDDLE_SEND_KEYS.has(key))) {
    return badRequest(json, 'Huddle 消息字段无效')
  }
  const peerId = typeof input.peerId === 'string' ? input.peerId.trim() : ''
  if (!peerId || peerId.length > 512 || /[\x00-\x1f\x7f]/.test(peerId)) return badRequest(json, '缺少或无效的联系人')
  const kind = clean(input.kind, 16)
  if (!HUDDLE_KINDS.has(kind)) return badRequest(json, '消息类型无效')
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) return badRequest(json, '消息不能为空')
  if (text.length > 20000) return badRequest(json, '消息不能超过 20000 字')
  const hasReplyTo = Object.hasOwn(input, 'replyTo')
  const replyTo = typeof input.replyTo === 'string' ? input.replyTo.trim() : ''
  if (hasReplyTo && (!replyTo || replyTo.length > 256 || /[\x00-\x1f\x7f]/.test(replyTo))) return badRequest(json, '回复引用无效')
  if (kind === 'reply' && !replyTo) return badRequest(json, '回复需要引用原消息')
  if (kind !== 'reply' && replyTo) return badRequest(json, '只有回复可以引用原消息')
  const clientRequestId = typeof input.clientRequestId === 'string' ? input.clientRequestId.trim() : ''
  if (!REQUEST_ID_PATTERN.test(clientRequestId)) return badRequest(json, '请求标识无效')

  const payload = {
    peerId,
    kind,
    text,
    clientRequestId,
    ...(replyTo ? { replyTo } : {}),
  }
  let raw
  try {
    raw = await api.request(`/api/threads/${encodeURIComponent(resolved.thread)}/huddle/messages`, payload)
  } catch (error) {
    const status = upstreamStatus(error)
    if (status === 400) return badRequest(json, 'Huddle 消息无效')
    if (status === 403) return json({ message: '当前会话无权发送此 Huddle 消息' }, 403)
    if (status === 404) return json({ message: 'Huddle 联系人或会话不可用' }, 404)
    return failUpstream(json, error, '无法发送 Huddle 消息')
  }
  const sent = normalizeHuddleDelivery(raw)
  if (!sent) return json({ message: '网关返回了无效的 Huddle 投递结果' }, 502)
  const result = { message: sent.message, duplicate: sent.duplicate }
  if (sent.message.deliveryState) result.deliveryState = sent.message.deliveryState
  if (sent.autoWake !== null) result.autoWake = sent.autoWake
  return json(result)
}

async function handleHuddleMessages(ctx) {
  if (ctx.method === 'POST') return handleHuddleSend(ctx)
  return handleHuddleMessageList(ctx)
}

export async function readSessionContext(api, thread, signal) {
  const tokenPath = `/api/usage?threadId=${encodeURIComponent(thread)}&days=1&tokensOnly=1&summary=1`
  const raw = object(await api.request(tokenPath, undefined, {}, signal))?.tokens
  const tokens = normalizeTokens(raw)
  const measured = tokens?.context ?? null
  const report = measured !== null ? object(raw?.contextBreakdown) : null
  const buckets = []
  if (report) {
    const source = [['instructions_tools', report.instructionsAndTools], ['chat', report.conversation]]
    for (const [id, value] of source) {
      const tokens = nonNeg(value)
      if (tokens > 0) buckets.push({ id, tokens })
    }
  }
  return {
    buckets,
    window: { measured, limit: tokens?.contextWindow ?? null },
    sessionTotal: Object.hasOwn(raw ?? {}, 'self') ? nonNeg(raw.self?.total) : tokens?.total ?? null,
    compacted: tokens?.contextState === 'awaiting_usage',
  }
}

// The sidebar is visible even without a session. Read only the gateway's
// quota snapshot, never session history or the usage statistics index.
async function handleSidebarQuota({ api, json }) {
  const harness = api.harness
  const source = QUOTA_SOURCES[harness]
  if (!source || source === 'pi') return json({ harness, unsupported: true })
  const raw = await api.request('/api/quotas?source=' + encodeURIComponent(source))
  const sources = new Map()
  mergeQuotaSources(sources, raw?.sources)
  const info = sources.get(source)
  const accounts = info?.accounts ?? []
  const current = accounts.filter(a => a.active || accounts.length === 1)
  const items = []
  for (const account of current) {
    const stale = account.status === 'stale' || info.status === 'stale'
    const updatedAt = account.updatedAt || info.updatedAt
    for (const window of account.windows) {
      const remaining = window.remainingPercent ?? (window.limit > 0 && window.used != null
        ? Math.max(0, 100 * (1 - window.used / window.limit)) : null)
      if (remaining != null) items.push({ label: window.label, remaining, resetsAt: window.resetsAt, stale, updatedAt })
    }
    if (!account.windows.length && account.balance) items.push({ balance: account.balance, stale, updatedAt })
  }
  const windows = source === 'agy'
    ? ['5h', '7d'].map(period => items.find(item => /^Gemini\b/i.test(item.label) && item.label.endsWith(period))).filter(Boolean)
    : items
  return json({ harness, items: windows.slice(0, 2), more: Math.max(0, windows.length - 2) })
}

async function handleUsage({ api, query, json, index }) {
  const resolved = await resolveSession(api, index, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const range = query.get('range') || 'today'
  if (!RANGES.has(range)) return badRequest(json, 'range 无效')
  const harness = resolved.harness
  const statsSource = STATS_SOURCES[harness] || null
  const quotaSource = QUOTA_SOURCES[harness] || null

  const settle = async fn => {
    try { return { ok: true, value: await fn() } } catch (error) { return { ok: false, error } }
  }
  const tokenPath = `/api/usage?threadId=${encodeURIComponent(resolved.thread)}&days=1&tokensOnly=1&summary=1`
  const fullPath = `/api/usage?threadId=${encodeURIComponent(resolved.thread)}&days=1`
  const needsProviderQuotas = Object.hasOwn(QUOTA_SOURCES, harness)
  const readSessionUsage = async () => {
    if (needsProviderQuotas) {
      try { return await api.request(fullPath) } catch { /* fall back to a token-only read */ }
    }
    return api.request(tokenPath)
  }
  const [sessionTry, statsTry, quotaTry] = await Promise.all([
    settle(readSessionUsage),
    statsSource
      ? settle(() => api.request(`/api/local-console/statistics?source=${encodeURIComponent(statsSource)}&range=${encodeURIComponent(range)}&pricing=${encodeURIComponent(statsSource || 'codex')}`))
      : Promise.resolve({ ok: false, unavailable: true }),
    quotaSource
      ? settle(() => api.request(`/api/quotas?source=${encodeURIComponent(quotaSource)}`))
      : Promise.resolve({ ok: false, unavailable: true }),
  ])

  let session = { available: false, tokens: null, error: null }
  if (sessionTry.ok) {
    const tokens = normalizeTokens(object(sessionTry.value)?.tokens)
    session = { available: Boolean(tokens), tokens, error: null }
  } else {
    session.error = upstreamMessage(sessionTry.error, '无法读取当前会话用量')
  }

  let stats = {
    available: false, source: statsSource, range, updatedAt: null, since: null, until: null,
    tokens: null, cost: null, models: [], index: null, error: null,
  }
  if (!statsSource) {
    stats.error = '该助手暂无用量统计来源'
  } else if (!statsTry.ok) {
    stats.error = upstreamMessage(statsTry.error, '无法读取用量统计')
  } else {
    const raw = object(statsTry.value)
    const totals = normalizeTokens(raw && raw.totals)
    if (!raw || !totals) {
      stats.error = '网关返回了无效的用量统计数据'
    } else {
      const index = object(raw.index)
      stats = {
        available: true,
        source: clean(raw.source, 32) || statsSource,
        range: clean(raw.range, 16) || range,
        updatedAt: str(raw.updatedAt, 64) || null,
        since: num(raw.since),
        until: num(raw.until),
        tokens: totals,
        cost: normalizeCost(raw.cost),
        models: normalizeModels(raw.models),
        index: index ? { running: index.running === true, error: clean(index.error, 200) || null } : null,
        error: null,
      }
    }
  }

  const quotaMap = new Map()
  const quotaErrors = []
  if (quotaTry.unavailable) {
    quotaErrors.push('该助手暂无独立额度来源')
  } else if (!quotaTry.ok) {
    quotaErrors.push(upstreamMessage(quotaTry.error, '无法读取额度'))
  } else {
    const raw = object(quotaTry.value)
    if (!raw || !Array.isArray(raw.sources)) quotaErrors.push('网关返回了无效的额度数据')
    else mergeQuotaSources(quotaMap, raw.sources)
  }
  if (sessionTry.ok) {
    const provider = object(object(sessionTry.value)?.providerQuotas)
    if (provider) {
      if (Array.isArray(provider.sources)) mergeQuotaSources(quotaMap, provider.sources)
      const error = clean(provider.error, 200)
      if (error) quotaErrors.push(error)
    }
  }
  if (quotaTry.ok && !quotaTry.unavailable && quotaMap.size === 0 && quotaErrors.length === 0) {
    quotaErrors.push('网关未返回额度数据')
  }
  const quota = { sources: [...quotaMap.values()], errors: [...new Set(quotaErrors)] }

  return json({ harness, range, session, stats, quota })
}

async function resolveSubagentFamily(api, index, findRow, id) {
  if (!/^ses_cmc[0-9a-f]{1,64}$/.test(id)) return { status: 400, message: '缺少或无效的会话标识' }
  const lookup = findRow ?? (async session => (await index()).sessions.get(session))
  let row = await lookup(id)
  const visited = new Set()
  while (row?.parentThreadId && !visited.has(row.thread)) {
    visited.add(row.thread)
    const parent = await lookup(sessionId(row.parentThreadId))
    if (!parent) break
    row = parent
  }
  const result = await resolveSession(api, index, row?.info.id ?? id, lookup)
  return result.status === 200 ? { ...result, catalog: await index() } : result
}

async function handleSubagents({ api, query, json, index, findRow, registerChild }) {
  const resolved = await resolveSubagentFamily(api, index, findRow, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const limit = qLimit(query, 50)
  if (limit === null) return badRequest(json, 'limit 无效')
  const cursor = qCursor(query)
  if (cursor === null) return badRequest(json, 'cursor 无效')
  const sessionsByThread = sessionMap(resolved.catalog)

  const [runningResult, historyResult, taskResult] = await Promise.allSettled([
    fetchRunningRows(api, resolved.thread, sessionsByThread),
    fetchHistoryPage(api, resolved.thread, limit, cursor, sessionsByThread),
    !cursor && api.request('/api/cross-harness/tasks?' + new URLSearchParams({
      parentId: resolved.thread, consume: '0', detail: 'compact', limit: String(Math.min(limit, 100)),
    })),
  ])
  const warnings = []
  let runningRows = []
  if (runningResult.status === 'fulfilled') runningRows = runningResult.value
  else warnings.push(upstreamMessage(runningResult.reason, '无法读取运行中的子代理'))
  let history = { threads: [], nextCursor: null }
  if (historyResult.status === 'fulfilled') history = historyResult.value
  else if (runningRows.length === 0 && !taskResult.value?.tasks?.length) {
    return failUpstream(json, historyResult.reason, '无法读取子代理')
  } else {
    warnings.push(upstreamMessage(historyResult.reason, '无法读取历史子代理'))
  }

  const merged = new Map()
  for (const row of runningRows) merged.set(row.id, row)
  for (const row of history.threads) {
    if (merged.has(row.id)) continue
    merged.set(row.id, row)
  }
  // A child can finish between the running and history snapshots.
  const tasks = taskResult.value?.tasks
  if (Array.isArray(tasks)) {
    const missing = tasks.filter(t => t.parentId === resolved.thread && t.childId && !merged.has(t.childId))
    if (missing.length) {
      const ids = new Set(missing.slice(0, 12).map(t => t.childId))
      const params = new URLSearchParams({ subagents: 'running', limit: '1', include: [...ids].join(',') })
      try {
        const page = await api.request('/api/threads?' + params)
        for (const raw of page.threads) {
          if (ids.has(raw.id) && parentThreadOf(raw) === resolved.thread)
            merged.set(raw.id, normalizeSubagentRow(raw, sessionsByThread))
        }
      } catch (error) { warnings.push(upstreamMessage(error, '无法补全最近子代理')) }
    }
  }
  for (const row of merged.values()) row.sessionId ??= registerChild(row.id)
  const threads = [...merged.values()].sort((a, b) =>
    Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const result = { threads, parentSessionId: resolved.row.info.id }
  if (history.nextCursor) result.nextCursor = history.nextCursor
  if (warnings.length) result.warning = warnings.join('；')
  return json(result)
}

async function handleSubagentDetail({ api, query, json, index, findRow, registerChild }) {
  const resolved = await resolveSubagentFamily(api, index, findRow, qText(query, 'session', 200))
  if (resolved.status !== 200) return json({ message: resolved.message }, resolved.status)
  const childId = clean(query.get('child'), 256)
  if (!childId) return badRequest(json, '缺少或无效的子代理')
  if (childId === resolved.thread) return json({ message: '子代理不存在或不属于当前会话' }, 404)
  const sessionsByThread = sessionMap(resolved.catalog)

  let row = null
  const direct = await api.threadById?.(childId).catch(() => null)
  if (direct && parentThreadOf(direct) === resolved.thread) row = normalizeSubagentRow(direct, sessionsByThread)
  let runningError = null
  if (!row) try {
    const running = await fetchRunningRows(api, resolved.thread, sessionsByThread)
    row = running.find(item => item.id === childId) || null
  } catch (error) { runningError = error }

  let historyError = null
  if (!row) {
    let cursor = ''
    let reachedEnd = false
    for (let page = 0; page < MAX_DETAIL_PAGES; page++) {
      let result
      try { result = await fetchHistoryPage(api, resolved.thread, 200, cursor, sessionsByThread) }
      catch (error) { historyError = error; break }
      row = result.threads.find(item => item.id === childId) || null
      if (row) break
      if (!result.nextCursor) { reachedEnd = true; break }
      cursor = result.nextCursor
    }
    if (!row && !reachedEnd) {
      // History stopped on an error or page limit: an unseen child is not proven absent.
      if (historyError) return failUpstream(json, historyError, '无法读取子代理')
    }
  }
  if (!row) {
    if (historyError && !runningError) return failUpstream(json, historyError, '无法读取子代理')
    return json({ message: '子代理不存在或不属于当前会话' }, 404)
  }

  const detail = { ...row, sessionId: row.sessionId || registerChild(row.id) }
  let previewError = null
  try {
    const raw = await api.request(`/api/threads/${encodeURIComponent(childId)}/close-preview`)
    const preview = object(raw)
    if (!preview) {
      previewError = '网关返回了无效的子代理详情'
    } else {
      const thread = object(preview.thread)
      const normalized = thread
        ? normalizeSubagentRow({ ...thread, status: preview.status || thread.status }, sessionsByThread)
        : null
      if (normalized) {
        detail.active = Boolean(normalized.active)
        for (const key of ['title', 'status', 'harness', 'role', 'nickname', 'task', 'model', 'effort', 'parentThreadId', 'updatedAt', 'createdAt', 'goal', 'sessionId']) {
          if (normalized[key] !== null && normalized[key] !== '') detail[key] = normalized[key]
        }
      }
      if (typeof preview.running === 'boolean') detail.running = preview.running
      if (typeof preview.canArchive === 'boolean') detail.canArchive = preview.canArchive
    }
  } catch (error) {
    const status = upstreamStatus(error)
    if (!status || status >= 500) previewError = upstreamMessage(error, '无法读取子代理详情')
  }
  if (previewError) detail.previewError = previewError

  let tokens = null
  let tokensError = null
  try {
    const raw = await api.request(`/api/usage?threadId=${encodeURIComponent(childId)}&days=1&tokensOnly=1&summary=1`)
    tokens = normalizeTokens(object(raw)?.tokens)
  } catch (error) {
    tokensError = upstreamMessage(error, '无法读取子代理用量')
  }
  detail.parentSessionId = detail.parentThreadId ? sessionId(detail.parentThreadId) : null
  detail.tokens = tokens
  if (tokensError) detail.tokensError = tokensError
  return json({ detail })
}

const HANDLERS = Object.freeze({
  '/api/cmc/permission': { methods: new Set(['GET', 'POST']), run: handlePermission },
  '/api/cmc/huddle/settings': { methods: new Set(['GET', 'POST']), run: handleHuddleSettings },
  '/api/cmc/huddle/contacts': { methods: new Set(['GET']), run: handleHuddleContacts },
  '/api/cmc/huddle/targets': { methods: new Set(['GET']), run: handleHuddleTargets },
  '/api/cmc/huddle/messages': { methods: new Set(['GET', 'POST']), run: handleHuddleMessages },
  '/api/cmc/usage': { methods: new Set(['GET']), run: handleUsage },
  '/api/cmc/sidebar-quota': { methods: new Set(['GET']), run: handleSidebarQuota },
  '/api/cmc/subagents': { methods: new Set(['GET']), run: handleSubagents },
  '/api/cmc/subagents/detail': { methods: new Set(['GET']), run: handleSubagentDetail },
})

export async function handlePanel({ api, req, route, query, json, bodyOf, index, findRow, registerChild = sessionId } = {}) {
  if (typeof route !== 'string' || !Object.prototype.hasOwnProperty.call(HANDLERS, route)) return false
  const entry = HANDLERS[route]
  const method = String(req && req.method || 'GET').toUpperCase()
  try {
    if (!entry.methods.has(method)) {
      json({ message: '不支持的请求方法' }, 405)
      return true
    }
    await entry.run({
      api, req, method,
      query: normalizeQuery(query, req),
      json, bodyOf, index, findRow, registerChild,
    })
  } catch {
    json({ message: '无法读取服务数据' }, 502)
  }
  return true
}
