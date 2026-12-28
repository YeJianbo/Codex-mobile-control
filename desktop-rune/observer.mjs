import { createHash, randomUUID } from 'node:crypto'
import { persistedMessageId, runeInboxId, sessionId, taskLink } from './scope.mjs'
import { transcript } from './events.mjs'
import { codexQuestionForm, isCodexQuestionId, parentQuestionNotice, questionChild, questionReplyKey } from './questions.mjs'

// One notification connection per window. The submission socket owns local
// turns. This stream only updates imported sessions already opened here.
const busy = status => status === "running" || status === "waiting_approval"

export function observeSessions(api, live, invalidate, readContext, prepareTasks, readRecent) {
  const streams = new Set(), opened = new Map()
  const seenEvents = new Set(), deliveredInbox = new Set(), deliveryEvidence = new Set(), historyEmitted = new Set()
  const inboxKnown = new Map(), reconcileTimers = new Map(), reconcileReads = new Map()
  const questionStates = new Map(), permissionStates = new Map()
  const timelines = new Map(), projectedUsers = new Set()
  const activeChildren = new Map()
  const recent = new Map()
  const execution = new Map()
  let recentTimer, recentDue, recentRead = false, recentReady = false
  let socket, reconnect, cursor, focus, refreshTimer, refreshRead, contextTimer, contextRead, lastContext, retry = 0
  let historyStamp, connected = false
  function remember(set, value, limit = 4096) {
    set.add(value)
    if (set.size > limit) set.delete(set.values().next().value)
  }
  function select(row, settings) {
    if (!execution.has(row.thread)) execution.set(row.thread, busy(row.status))
    opened.delete(row.thread)
    opened.set(row.thread, row)
    if (opened.size > 128) {
      const expired = opened.keys().next().value
      opened.delete(expired)
      inboxKnown.delete(expired)
      clearTimeout(reconcileTimers.get(expired))
      reconcileTimers.delete(expired)
      reconcileReads.delete(expired)
      questionStates.delete(expired)
      permissionStates.delete(expired)
      timelines.delete(expired)
      activeChildren.delete(expired)
      if (!recent.has(expired)) execution.delete(expired)
    }
    if (settings) live.select(row, settings)
  }
  function setFocus(row, resume = false) {
    if (row) select(row)
    if (focus === row?.thread) {
      if (resume && row) {
        scheduleRefresh(0)
        syncPrompts(row)
      }
      return
    }
    focus = row?.thread
    historyStamp = undefined
    lastContext = undefined
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    refreshRead?.abort()
    contextRead?.abort()
    if (socket?.readyState === 1)
      socket.send(JSON.stringify({ type: 'thread.focus', requestId: randomUUID(), threadId: focus ?? '' }))
    if (!row) return
    if (row.agent === 'codex') void readForms(row, true).catch(() => {})
    scheduleRefresh()
    scheduleContext()
    scheduleReconcile(row)
  }
  function emit(row, type, data = {}) {
    const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type: /^(form|permission|experimental)\./.test(type) ? type : 'session.' + type,
      created: Date.now(), location: row.info.location, data: { sessionID: row.info.id, ...data } }
    for (const stream of streams) stream.sendEvent(event)
  }
  // The host has no pin API or session.pinned handler: the native pinned
  // section only reflects the document read at launch. Emit the event so the
  // plugin sidebar widget can refetch the delta; the host ignores it.
  function notifyPinned(row, pinned) {
    emit(row, 'pinned', { pinned: pinned === true })
  }
  function markViewed(row, idle) {
    if (row.info.time) row.info.time.viewed = Math.max(row.info.time.viewed ?? 0, idle)
    emit(row, 'viewed', { idle })
  }
  function questions(row) {
    let state = questionStates.get(row.thread)
    if (!state) {
      state = { revision: 0, forms: new Map(), replies: new Map() }
      questionStates.set(row.thread, state)
    }
    return state
  }
  // Desktop async questions can arrive as completed call snapshots only.
  // The pending endpoint owns the fields and IDs, never infer them from prose.
  const questionProbes = new Map()
  function probeQuestion(row, event) {
    if (event.type !== 'message.delta' || !event.textComplete || !event.itemId?.startsWith('call_')) return
    const id = 'desktop-question:' + event.itemId
    const key = row.thread + ':' + id
    if (questionProbes.has(key) || questions(row).forms.has(id)) return
    const probe = async attempt => {
      if (!opened.has(row.thread)) { questionProbes.delete(key); return }
      const forms = await readForms(row, true).catch(() => [])
      if (!questionProbes.has(key)) return
      if (forms.some(form => form.id === id) || attempt === 2) questionProbes.delete(key)
      else questionProbes.set(key, setTimeout(() => probe(attempt + 1), attempt ? 1800 : 450))
    }
    questionProbes.set(key, setTimeout(() => probe(0), 80))
  }
  const pendingReads = new Map()
  function pendingFor(thread) {
    if (pendingReads.has(thread)) return pendingReads.get(thread)
    const read = Promise.resolve(api.pending(thread)).finally(() => {
      if (pendingReads.get(thread) === read) pendingReads.delete(thread)
    })
    pendingReads.set(thread, read)
    return read
  }
  function syncPrompts(row) {
    pendingReads.delete(row.thread)
    void readForms(row, true).catch(() => {})
    void readPermissions(row, true).catch(() => {})
  }
  async function readFormsOnce(row, notify, knownChildren, onlyChild) {
    const state = questions(row)
    const revision = state.revision
    const next = new Map()
    if (knownChildren) {
      for (const form of state.forms.values()) if (!form[questionChild]) next.set(form.id, form)
    } else if (api.pending) {
      const approvals = await pendingFor(row.thread)
      for (const approval of approvals) {
        const form = codexQuestionForm(row, approval)
        if (form) next.set(form.id, form)
      }
      // A child session opened inside another harness's window is filtered
      // out by that window's pending() owner check; read its own approvals
      // directly so the child can still answer in place.
      if (!next.size && row.info.parentID && api.request) {
        try {
          const query = new URLSearchParams({ threadId: row.thread })
          const { approvals: own } = await api.request('/api/approvals?' + query)
          for (const approval of own ?? []) {
            if (approval.threadId !== row.thread || approval.status !== 'pending') continue
            const form = codexQuestionForm(row, approval)
            if (form) next.set(form.id, form)
          }
        } catch { /* pending() above already found nothing usable */ }
      }
    }
    if (!row.info.parentID && prepareTasks?.activeChildren && api.request) {
      const previous = [...state.forms.values()].filter(form => form[questionChild])
      const children = knownChildren ?? await prepareTasks.activeChildren(row, []).catch(() => null)
      if (!children) for (const form of previous) next.set(form.id, form)
      const candidates = (children ?? []).filter(child => child.status === 'waiting_approval' || child.id === onlyChild ||
        previous.some(form => form[questionChild] === child.id))
      const forms = await Promise.all(candidates.map(async child => {
        try {
          const query = new URLSearchParams({ threadId: child.id })
          const { approvals } = await api.request('/api/approvals?' + query)
          return approvals.filter(approval => approval.threadId === child.id && approval.status === 'pending')
            .map(approval => codexQuestionForm(row, approval, child)).filter(Boolean)
        } catch {
          return previous.filter(form => form[questionChild] === child.id)
        }
      }))
      for (const form of forms.flat()) next.set(form.id, form)
    }
    if (revision !== state.revision) return [...state.forms.values()]
    for (const id of state.forms.keys()) if (!next.has(id)) emit(row, 'form.cancelled', { id })
    if (notify) {
      for (const [id, form] of next) if (!state.forms.has(id)) emit(row, 'form.created', { form })
    }
    state.forms = next
    return [...next.values()]
  }
  async function readForms(row, notify = false, knownChildren, onlyChild) {
    const state = questions(row)
    if (state.inflight) {
      state.pendingRead = {
        notify: Boolean(state.pendingRead?.notify || notify),
        knownChildren: state.pendingRead && !state.pendingRead.knownChildren ? undefined : knownChildren,
        onlyChild: onlyChild || state.pendingRead?.onlyChild,
      }
      return state.inflight
    }
    const run = (async () => {
      let curNotify = notify, curChildren = knownChildren, curOnly = onlyChild
      let latest
      while (true) {
        latest = await readFormsOnce(row, curNotify, curChildren, curOnly)
        if (!state.pendingRead) break
        const next = state.pendingRead
        state.pendingRead = undefined
        curNotify = next.notify
        curChildren = next.knownChildren
        curOnly = next.onlyChild
      }
      return latest
    })()
    state.inflight = run
    try { return await run } finally {
      if (state.inflight === run) state.inflight = undefined
    }
  }
  function settleForm(row, id, type) {
    const state = questionStates.get(row.thread)
    if (!state || (!isCodexQuestionId(id) && !state.forms.has(id))) return
    state.revision++
    if (state.forms.delete(id)) emit(row, 'form.' + type, { id })
  }
  function publishUser(row, message, delivered = false) {
    const messageID = message?.[persistedMessageId]
    if (messageID && delivered) live.running.get(row.info.id)?.userDelivered?.(messageID)
    if (!messageID || projectedUsers.has(messageID)) return
    remember(projectedUsers, messageID)
    emit(row, 'user.message', { messageID, text: message.text, files: message.files ?? [], time: message.time })
  }
  function answerForm(row, form, answers) {
    const [message] = transcript([{
      type: 'user.message', createdAt: new Date().toISOString(), questionReplyId: form.id,
      questionReplies: form.fields.map(({ key, title }) => ({ question: title, answer: answers[key] })),
    }], row.info.id).data
    if (message) {
      const replies = questions(row).replies
      replies.set(message[persistedMessageId], message)
      if (replies.size > 32) replies.delete(replies.keys().next().value)
      publishUser(row, message, !form[questionChild])
    }
    settleForm(row, form.id, 'replied')
    if (focus === row.thread) scheduleRefresh()
  }
  async function submitForm(row, form, answers) {
    const result = form[questionChild]
      ? await api.request('/api/approvals/' + encodeURIComponent(form.id) + '/answer', {
          threadId: form[questionChild],
          answers: Object.fromEntries(Object.entries(answers).map(([key, answer]) => [key, { answers: [answer] }])),
        })
      : await api.decide({ id: form.id, threadId: row.thread, answers })
    answerForm(row, form, answers)
    return result
  }
  const PERMISSION_TYPES = ['command', 'file', 'permission', 'desktop']
  function permissions(row) {
    let state = permissionStates.get(row.thread)
    if (!state) {
      state = { revision: 0, perms: new Map() }
      permissionStates.set(row.thread, state)
    }
    return state
  }
  function mapPermissionAction(type) {
    return ({ command: 'bash', file: 'edit', permission: 'external_directory', desktop: 'cmc' })[type] || 'cmc'
  }
  function extractPermissionResources(approval) {
    const found = []
    const push = value => { if (typeof value === 'string' && value.trim()) found.push(value) }
    let parsed
    try { parsed = approval?.detail ? JSON.parse(approval.detail) : undefined } catch { parsed = undefined }
    const sources = [parsed, parsed?.toolCall, approval]
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue
      if (Array.isArray(src.command)) src.command.forEach(push)
      else push(src.command)
      if (Array.isArray(src.paths)) src.paths.forEach(push)
      push(src.path)
      push(src.filePath)
      push(src.file_path)
      if (Array.isArray(src.resources)) src.resources.forEach(push)
    }
    return [...new Set(found)]
  }
  function buildPermission(row, approval, child) {
    const id = approval?.id ?? approval?.approvalId
    if (typeof id !== 'string' || !id) return null
    return {
      id, sessionID: row.info.id,
      action: mapPermissionAction(approval.approvalType),
      resources: extractPermissionResources(approval),
      message: approval.title || '需要审批',
      save: [],
      metadata: {
        required: true,
        title: approval.title || '',
        ...(approval.detail ? { detail: String(approval.detail).slice(0, 1200) } : {}),
        ...(child ? { source: child.title || '子代理', childThreadID: child.id } : {}),
        ownerThreadID: approval.threadId || (child ? child.id : row.thread),
      },
    }
  }
  function settlePermission(row, id) {
    const state = permissionStates.get(row.thread)
    if (!state?.perms.has(id)) return
    state.revision++
    state.perms.delete(id)
    emit(row, 'permission.replied', { requestID: id })
  }
  async function readPermissionsOnce(row, notify, knownChildren, onlyChild) {
    const state = permissions(row)
    const revision = state.revision
    const next = new Map()
    if (knownChildren) {
      for (const perm of state.perms.values()) if (!perm.metadata?.childThreadID) next.set(perm.id, perm)
    } else if (api.pending) {
      for (const approval of await pendingFor(row.thread)) {
        if (!PERMISSION_TYPES.includes(approval.approvalType)) continue
        const perm = buildPermission(row, approval)
        if (perm) next.set(perm.id, perm)
      }
      if (!next.size && row.info.parentID && api.request) {
        try {
          const query = new URLSearchParams({ threadId: row.thread })
          const { approvals: own } = await api.request('/api/approvals?' + query)
          for (const approval of own ?? []) {
            if (approval.threadId !== row.thread || approval.status !== 'pending' ||
              !PERMISSION_TYPES.includes(approval.approvalType)) continue
            const perm = buildPermission(row, approval)
            if (perm) next.set(perm.id, perm)
          }
        } catch { /* pending() above already found nothing usable */ }
      }
    }
    if (!row.info.parentID && prepareTasks?.activeChildren && api.request) {
      const previous = [...state.perms.values()].filter(perm => perm.metadata?.childThreadID)
      const children = knownChildren ?? await prepareTasks.activeChildren(row, []).catch(() => null)
      if (!children) for (const perm of previous) next.set(perm.id, perm)
      const candidates = (children ?? []).filter(child => child.status === 'waiting_approval' || child.id === onlyChild ||
        previous.some(perm => perm.metadata.childThreadID === child.id))
      const lists = await Promise.all(candidates.map(async child => {
        try {
          const query = new URLSearchParams({ threadId: child.id })
          const { approvals } = await api.request('/api/approvals?' + query)
          return approvals.filter(approval => approval.threadId === child.id && approval.status === 'pending' &&
            PERMISSION_TYPES.includes(approval.approvalType))
            .map(approval => buildPermission(row, approval, child)).filter(Boolean)
        } catch {
          return previous.filter(perm => perm.metadata.childThreadID === child.id)
        }
      }))
      for (const perm of lists.flat()) next.set(perm.id, perm)
    }
    if (revision !== state.revision) return [...state.perms.values()]
    for (const id of state.perms.keys()) if (!next.has(id)) emit(row, 'permission.replied', { requestID: id })
    if (notify) {
      for (const [id, perm] of next) if (!state.perms.has(id)) emit(row, 'permission.asked', perm)
    }
    state.perms = next
    return [...next.values()]
  }
  async function readPermissions(row, notify = false, knownChildren, onlyChild) {
    const state = permissions(row)
    if (state.inflight) {
      state.pendingRead = {
        notify: Boolean(state.pendingRead?.notify || notify),
        knownChildren: knownChildren ?? state.pendingRead?.knownChildren,
        onlyChild: onlyChild || state.pendingRead?.onlyChild,
      }
      return state.inflight
    }
    const run = (async () => {
      let curNotify = notify, curChildren = knownChildren, curOnly = onlyChild
      let latest
      while (true) {
        latest = await readPermissionsOnce(row, curNotify, curChildren, curOnly)
        if (!state.pendingRead) break
        const next = state.pendingRead
        state.pendingRead = undefined
        curNotify = next.notify
        curChildren = next.knownChildren
        curOnly = next.onlyChild
      }
      return latest
    })()
    state.inflight = run
    try { return await run } finally {
      if (state.inflight === run) state.inflight = undefined
    }
  }
  async function submitPermission(row, perm, decision) {
    const mapped = decision === 'reject' || decision === 'decline' ? 'decline' : 'accept'
    const threadId = perm?.metadata?.childThreadID || perm?.metadata?.ownerThreadID || row.thread
    let result
    try {
      result = await api.decide({ id: perm.id, threadId, decision: mapped })
    } catch (error) {
      // A cross-harness child can be filtered out of decide()'s pending
      // lookup; resolve its approval directly when possible.
      if (threadId === row.thread || typeof api.request !== 'function') throw error
      result = await api.request('/api/approvals/' + encodeURIComponent(perm.id) + '/resolve', { decision: mapped })
    }
    settlePermission(row, perm.id)
    return result
  }
  async function activeJobs(sessionID, resolve) {
    const row = sessionID
      ? (opened.get(sessionID) || [...opened.values()].find(item => item.info.id === sessionID) || await resolve?.(sessionID))
      : opened.get(focus)
    if (!row) return []
    await refreshChildJobs(row)
    return [...(activeChildren.get(row.thread)?.values() ?? [])]
      .map(info => ({ ...info, time: { ...info.time } }))
  }
  function includeRecentReplies(row, messages) {
    const replies = questionStates.get(row.thread)?.replies
    if (!replies?.size) return messages
    const data = messages.slice()
    for (const message of messages) replies.delete(message[persistedMessageId])
    for (const reply of replies.values()) {
      const after = data.findIndex(message => message.time?.created > reply.time.created)
      if (after < 0) data.push({ ...reply })
      else data.splice(after, 0, { ...reply })
    }
    return data
  }
  function noteHistoryPage(row, data) {
    let map = timelines.get(row.thread)
    if (!map) {
      map = new Map()
      timelines.set(row.thread, map)
      if (focus === row.thread) historyStamp = undefined
    }
    for (const item of data) {
      const id = item[persistedMessageId]
      if (id && !map.has(id)) map.set(id, item)
      if (item.type === 'user' && id) remember(projectedUsers, id)
    }
    while (map.size > 256) map.delete(map.keys().next().value)
  }
  function publishHistoryTail(row, data, ownTurn) {
    const previous = timelines.get(row.thread)
    if (!previous) return false
    let started = false
    const tail = data.slice(-200)
    // Keep previously published ids across narrow turns=1 refreshes so a later
    // wider history read never replays an older message at the bottom of the timeline.
    const next = new Map(previous)
    for (const item of tail) {
      const id = item[persistedMessageId]
      if (!id) continue
      const before = previous.get(id)
      const ownStep = live.ownsStep?.(id)
      if (ownTurn && !ownStep) continue
      next.delete(id)
      next.set(id, item)
      if (item.type === 'user') {
        if (!before) publishUser(row, item)
        continue
      }
      if (item.type !== 'assistant') continue
      const send = (type, properties) => emit(row, type, { assistantMessageID: id, ...properties })
      if (!before && !ownStep) {
        started = true
        send('step.started', { started: item.time.created, agent: row.info.agent, model: row.info.model })
      }
      const ordinals = { text: 0, reasoning: 0 }
      const previousParts = before?.content ?? []
      const oldText = previousParts.filter(part => part.type === 'text')
      const oldReasoning = previousParts.filter(part => part.type === 'reasoning')
      const oldTools = new Map(previousParts.filter(part => part.type === 'tool').map(part => [part.id, part]))
      for (const part of item.content) {
        if (ownStep && (part.type !== 'tool' || !part[taskLink])) continue
        if (part.type === 'text' || part.type === 'reasoning') {
          // The wire ordinals count parts of each kind independently.
          const ordinal = ordinals[part.type]++
          const old = (part.type === 'text' ? oldText : oldReasoning)[ordinal]
          const native = part.native ? { native: part.native } : {}
          if (!old) send(part.type + '.started', { ordinal, ...native })
          if (!old || part.text !== old.text)
            send(part.type + '.ended', { ordinal, text: part.text, ...native })
        } else if (part.type === 'tool') {
          const oldTool = oldTools.get(part.id)
          if (JSON.stringify(oldTool) === JSON.stringify(part)) continue
          const { status, input, content, error, metadata } = part.state
          if (!oldTool || oldTool.state.status !== status && status === 'running' ||
              oldTool.state.input.description !== input.description ||
              part.name === 'todowrite' && JSON.stringify(oldTool.state.input.todos) !== JSON.stringify(input.todos))
            send('tool.called', { id: part.id, name: part.name, input, executed: true })
          if (status === 'completed' || status === 'error')
            send(status === 'completed' ? 'tool.success' : 'tool.failed', { id: part.id, content, error, metadata, executed: true })
          else if (metadata)
            send('tool.progress', { id: part.id, metadata })
        }
      }
      if (!ownStep && item.time.completed !== undefined && item.time.completed !== before?.time.completed)
        send('step.ended', { finish: 'stop', eventCreated: item.time.completed, files: item.snapshot?.files ?? [] })
    }
    while (next.size > 256) next.delete(next.keys().next().value)
    timelines.set(row.thread, next)
    return started
  }
  // The gateway only publishes user.message after the steer/turn RPC succeeds,
  // and queue entries travel by id, so requestId is the delivery receipt.
  // Matching by text would confirm other messages that happen to read alike.
  function inboxKey(row, inboxID) { return row.info.id + '/' + inboxID }
  function noteDelivered(row, inboxID) {
    if (!inboxID) return
    const key = inboxKey(row, inboxID)
    if (deliveredInbox.has(key)) return
    remember(deliveredInbox, key, 1024)
    emit(row, 'inbox.delivered', { inboxID })
  }
  function emitHistory(row, event = {}) {
    const identity = event.requestId || event.turnId || event.eventId || ''
    const stamp = event.type === 'turn.completed' && identity ? 'completed:' + identity
      : event.type === 'thread.history.changed' ? event.eventId || '' : identity
    if (stamp) {
      const key = row.thread + '/' + stamp
      if (historyEmitted.has(key)) return
      remember(historyEmitted, key, 1024)
    }
    emit(row, 'history.changed')
  }
  function scheduleReconcile(row) {
    if (!live.inbox || reconcileTimers.has(row.thread)) return
    reconcileTimers.set(row.thread, setTimeout(() => {
      reconcileTimers.delete(row.thread)
      void reconcileInbox(row)
    }, 350))
  }
  // The gateway queue list is authoritative: entries stay listed while queued,
  // sending or failed, and leave it only when sent or removed. Diffing against
  // the last snapshot keeps cards for failed entries instead of clearing them.
  async function reconcileInbox(row) {
    if (reconcileReads.has(row.thread)) { scheduleReconcile(row); return }
    const token = {}
    reconcileReads.set(row.thread, token)
    try {
      const items = await live.inbox(row)
      if (reconcileReads.get(row.thread) !== token || opened.get(row.thread) !== row) return
      const previous = inboxKnown.get(row.thread) ?? new Map()
      const next = new Map()
      for (const item of items ?? []) {
        if (!item?.id) continue
        next.set(item.id, item.delivery || 'queue')
        const key = inboxKey(row, item.id)
        const restored = deliveredInbox.has(key)
        deliveredInbox.delete(key)
        deliveryEvidence.delete(key)
        if (restored || !previous.has(item.id)) {
          emit(row, 'inbox.enqueued', { inboxID: item.id,
            item: { type: 'user', delivery: item.delivery || 'queue', payload: item.payload ?? { text: '' } } })
        }
      }
      for (const id of previous.keys()) {
        if (next.has(id)) continue
        const key = inboxKey(row, id)
        if (deliveredInbox.has(key)) continue
        // Gone with a user.message receipt: delivered. Gone without one: it was
        // cancelled or removed elsewhere (for example a deleted queue card).
        if (deliveryEvidence.has(key)) noteDelivered(row, id)
        else emit(row, 'inbox.cancelled', { inboxID: id })
      }
      inboxKnown.set(row.thread, next)
    } catch {
      // Keep the previous snapshot; the next event or reconnect retries.
    } finally {
      if (reconcileReads.get(row.thread) === token) reconcileReads.delete(row.thread)
    }
  }
  function handleUserMessage(row, event) {
    const requestId = typeof event.requestId === 'string' ? event.requestId : ''
    const inboxID = runeInboxId(row.info.id, requestId, true) ?? requestId
    if (event.status === 'queued') {
      // Admitted to the queue, not delivered: let the authoritative list add the card.
      scheduleReconcile(row)
      return
    }
    if (parentQuestionNotice(event.text)) {
      void readForms(row, true).catch(() => {})
      return
    }
    if (event.userVisible !== false && (requestId || event.itemId || event.questionReplyId)) {
      api.linkMedia?.(row.thread, [event])
      const [message] = transcript([event], row.info.id).data
      publishUser(row, message, true)
    }
    if (inboxID) {
      remember(deliveryEvidence, inboxKey(row, inboxID), 1024)
      noteDelivered(row, inboxID)
    }
    emitHistory(row, event)
    scheduleReconcile(row)
  }
  function scheduleContext() {
    if (!streams.size || !focus || !readContext || contextTimer) return
    contextTimer = setTimeout(async () => {
      contextTimer = undefined
      if (contextRead) { scheduleContext(); return }
      const row = opened.get(focus)
      if (!row) return
      const read = contextRead = new AbortController()
      try {
        const context = await readContext(row, read.signal)
        if (read.signal.aborted) return
        const step = row.contextStep
        const signature = JSON.stringify([step?.id, context])
        if (lastContext === signature) return
        lastContext = signature
        const measured = context.window.measured
        if (step && Number.isSafeInteger(measured) && measured >= 0) {
          emit(row, 'step.ended', {
            assistantMessageID: step.id, eventCreated: step.completed, tokens: { input: measured },
          })
        }
        emit(row, 'context.updated', { window: context.window })
      } catch {
        // The next usage event or reconnect retries.
      } finally {
        contextRead = undefined
      }
    }, 650)
  }

  const childReads = new Map()
  function refreshChildJobs(row) {
    if (!prepareTasks?.activeChildren || row.info.parentID) return
    if (childReads.has(row.thread)) return childReads.get(row.thread)
    const read = readChildJobs(row).finally(() => childReads.delete(row.thread))
    childReads.set(row.thread, read)
    return read
  }
  async function readChildJobs(row) {
    const old = activeChildren.get(row.thread) ?? new Map()
    try {
      const children = await prepareTasks.activeChildren(row, [...old.keys()])
      if (!childReads.has(row.thread)) return
      const next = new Map()
      const candidates = new Map(children.map(child => [child.id, child]))
      for (const child of children) {
        if (!busy(child.status)) continue
        const childSessionID = sessionId(child.id)
        const info = {
          id: 'job_cmc_' + childSessionID.slice(7), kind: 'subagent', status: 'running',
          sessionID: row.info.id, childSessionID, title: child.title,
          description: child.subagent?.task || child.title, agent: child.harness,
          time: { started: Date.parse(child.subagent?.startedAt || child.createdAt) || 0 },
        }
        if (JSON.stringify(info) !== JSON.stringify(old.get(child.id))) emit(row, 'experimental.job.updated', { info })
        next.set(child.id, info)
      }
      for (const [id, info] of old) {
        if (next.has(id)) continue
        const child = candidates.get(id)
        const status = ({ completed: 'completed', failed: 'error', error: 'error', interrupted: 'cancelled' })[child?.status] || 'inactive'
        const completed = Date.parse(child?.updatedAt)
        emit(row, 'experimental.job.updated', { info: { ...info, status,
          time: { ...info.time, ...(Number.isFinite(completed) && { completed }) } } })
      }
      activeChildren.set(row.thread, next)
      if (children.some(child => child.status === 'waiting_approval') ||
          [...(questionStates.get(row.thread)?.forms.values() ?? [])].some(form => form[questionChild]))
        await readForms(row, true, children)
      if (children.some(child => child.status === 'waiting_approval') ||
          [...(permissionStates.get(row.thread)?.perms.values() ?? [])].some(perm => perm.metadata?.childThreadID))
        await readPermissions(row, true, children)
    } catch { /* A failed read must not clear still-running children. */ }
  }

  // Native Codex can append to the rollout without a corresponding gateway
  // user event. Reconcile the current view even during a remote turn.
  let refreshDue = 0
  function scheduleRefresh(delay = 500) {
    if (!streams.size || !focus) return
    const due = Date.now() + delay
    if (refreshTimer) {
      // A busy stream must not push an already scheduled refresh out forever.
      if (refreshDue <= due) return
      clearTimeout(refreshTimer)
    }
    refreshDue = due
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      const row = opened.get(focus)
      if (row) void refresh(row)
    }, delay)
  }
  async function refresh(row) {
    if (refreshRead) { scheduleRefresh(1500); return }
    const read = refreshRead = new AbortController()
    try {
      await refreshChildJobs(row)
      if (read.signal.aborted) return
      const runner = live.running.get(row.info.id)
      if (runner && !runner.showTaskCards) return
      const { data, settings, status } = await api.history(row.thread, 1, read.signal)
      await prepareTasks?.(row, data)
      const ownTurn = live.running.get(row.info.id)
      if (read.signal.aborted || (ownTurn && ownTurn !== runner)) return
      if (!ownTurn) live.select(row, settings)
      const stamp = createHash('sha256').update(JSON.stringify([Boolean(ownTurn), data])).digest('base64url')
      if (!ownTurn && busy(status)) update(row, status)
      let replayStarted = false
      if (historyStamp !== stamp) {
        replayStarted = publishHistoryTail(row, data, Boolean(ownTurn))
        historyStamp = stamp
        emitHistory(row)
        scheduleContext()
      }
      // OpenCode starts an execution on step.started, even for a replayed
      // finished step. Clear it after the last part reaches the desktop.
      if (!ownTurn && status && !busy(status)) {
        const endedAt = data.findLast(item => item.type === 'assistant' && item.time?.completed)?.time.completed
        update(row, status, replayStarted, row.info.time?.idle ?? endedAt)
      }
    } catch {
      if (!read.signal.aborted && focus === row.thread) scheduleRefresh(5000)
    } finally {
      refreshRead = undefined
      if (focus === row.thread) {
        if (!connected || !readRecent) scheduleRefresh(busy(row.status) ? 5000 : 12000)
      }
    }
  }
  function update(row, status, replayStarted = false, eventCreated) {
    // Catalog reads mutate row.status independently of the events sent to the UI.
    const wasBusy = execution.get(row.thread) ?? busy(row.status)
    execution.set(row.thread, busy(status))
    row.status = status
    if (busy(status) && !wasBusy) emit(row, 'execution.started')
    if (!busy(status) && (replayStarted || wasBusy)) {
      const outcome = status === 'interrupted' ? 'interrupted' : ['error', 'failed'].includes(status) ? 'failed' : 'succeeded'
      const ended = Number.isFinite(eventCreated) && eventCreated > 0 ? eventCreated : undefined
      emit(row, wasBusy ? 'execution.' + outcome : 'idle', { eventCreated: ended })
      if (ended && row.info.time?.viewed >= ended) markViewed(row, row.info.time.viewed)
    }
  }
  function scheduleRecent(delay = 400) {
    if (!readRecent || !streams.size) return
    const due = Date.now() + delay
    if (recentTimer && recentDue <= due) return
    clearTimeout(recentTimer)
    recentDue = due
    recentTimer = setTimeout(async () => {
      recentTimer = undefined
      if (recentRead) return scheduleRecent(1500)
      recentRead = true
      try {
        const rows = await readRecent()
        if (!streams.size) return
        const first = !recentReady
        recentReady = true
        for (const row of rows) {
          const prior = recent.get(row.thread)
          if (row.nativeAlias) {
            // A provider-backed native session owns this UI row. Forget the
            // mirror in the desktop cache when a binding arrives.
            if (!prior?.nativeAlias) emit(row, 'deleted')
            execution.delete(row.thread)
          } else {
            if ((!prior && !first) || prior?.nativeAlias) emit(row, 'created', row.info)
            if (prior && !prior.nativeAlias && prior.info.title !== row.info.title)
              emit(row, 'renamed', { title: row.info.title })
            if (prior && !prior.nativeAlias && ((row.pinnedIndex ?? -1) >= 0) !== ((prior.pinnedIndex ?? -1) >= 0))
              emit(row, 'pinned', { pinned: (row.pinnedIndex ?? -1) >= 0 })
            if (row.thread === focus && activeChildren.get(row.thread)?.size) void refreshChildJobs(opened.get(focus) ?? row)
            if (row.thread === focus && prior &&
                (row.status !== prior.status || row.info.time?.updated !== prior.info.time?.updated)) {
              scheduleRefresh()
              if (row.status === 'waiting_approval' || prior.status === 'waiting_approval') syncPrompts(row)
            }
            if (row.thread !== focus && !live.running.has(row.info.id)) {
              if (!prior || prior.nativeAlias) execution.set(row.thread, first && busy(row.status))
              update(row, row.status, false, row.info.time?.idle)
            }
            const viewed = row.info.time?.viewed
            if (viewed > 0 && viewed !== prior?.info.time?.viewed) markViewed(row, viewed)
          }
          recent.delete(row.thread)
          recent.set(row.thread, row)
        }
        while (recent.size > 512) {
          const thread = recent.keys().next().value
          recent.delete(thread)
          if (!opened.has(thread)) execution.delete(thread)
        }
      } catch { scheduleRefresh(12000) }
      finally {
        recentRead = false
        scheduleRecent(15000)
      }
    }, delay)
  }
  function notifyApprovals() {
    for (const stream of streams) stream.sendEvent({ id: 'evt_' + randomUUID().replaceAll('-', ''),
      type: 'session.cmc.approvals.changed', created: Date.now(), data: {} })
  }
  function start() {
    if (!streams.size || !api.connect || socket) return
    const query = new URLSearchParams({ streamThread: focus ?? '', activityDetails: 'deferred' })
    if (cursor) query.set('lastEventId', cursor)
    const conn = socket = api.connect(query)
    conn.on('error', () => conn.close())
    conn.on('close', () => {
      if (socket !== conn) return
      socket = undefined
      connected = false
      scheduleRefresh(12000)
      if (streams.size) reconnect = setTimeout(start, Math.min(30000, 1000 * 2 ** Math.min(5, retry++)))
    })
    conn.on('message', raw => {
      if (socket !== conn) return
      let event
      try { event = JSON.parse(String(raw)) } catch { return }
      if (event.type === 'connected') {
        connected = true
        notifyApprovals()
        scheduleRecent()
        retry = 0
        if (event.replayGap) {
          cursor = undefined; query.delete('lastEventId'); invalidate()
        }
        scheduleRefresh()
        lastContext = undefined
        scheduleContext()
        for (const row of opened.values()) {
          if (row.thread === focus) { syncPrompts(row); continue }
          if (questionStates.get(row.thread)?.forms.size)
            void readForms(row, true).catch(() => {})
          if (permissionStates.get(row.thread)?.perms.size)
            void readPermissions(row, true).catch(() => {})
        }
        if (event.replayGap) {
          for (const row of opened.values()) { emitHistory(row); scheduleReconcile(row) }
        } else if (focus && opened.has(focus)) {
          scheduleReconcile(opened.get(focus))
        }
        return
      }
      const replay = event.replayed && !query.has('lastEventId')
      if (event.eventId) cursor = event.eventId
      if (replay) return
      if (event.type === 'thread.read-state.changed') scheduleRecent()
      if (!event.threadId) return
      if (event.eventId) {
        if (seenEvents.has(event.eventId)) return
        remember(seenEvents, event.eventId)
      }
      const row = opened.get(event.threadId)
      if (event.type === 'approval.requested' || event.type === 'approval.resolved' || event.type === 'turn.completed') {
        pendingReads.delete(event.threadId)
        if (event.type === 'turn.completed' && event.threadId === focus && row) {
          const runner = live.running.get(row.info.id)
          if (runner) runner.onSettled = () => { if (focus === row.thread) scheduleRefresh() }
          syncPrompts(row)
        }
        if (event.type !== 'turn.completed') notifyApprovals()
      }
      if (event.type === 'thread.read') {
        const viewedRow = row ?? recent.get(event.threadId)
        if (viewedRow && !viewedRow.nativeAlias) markViewed(viewedRow, event.readThrough)
        return
      }
      if (event.type === 'thread.started' || (!row && ['thread.title.updated', 'turn.started', 'turn.completed', 'user.message'].includes(event.type)))
        scheduleRecent()
      // A newly spawned child has no opened row yet. Resolve ownership from
      // the focused parent's bounded family probe before publishing any job.
      if (focus && event.threadId !== focus && !opened.get(focus)?.info.parentID &&
          (event.type === 'thread.started' || event.type === 'turn.started' ||
           (event.type === 'turn.completed' && activeChildren.get(focus)?.has(event.threadId)))) {
        const parent = opened.get(focus)
        if (parent) void refreshChildJobs(parent)
      }
      if (['thread.started', 'thread.title.updated', 'turn.started', 'turn.completed', 'user.message', 'queue.updated', 'thread.history.changed'].includes(event.type))
        invalidate()
      if (event.type === 'approval.requested' && event.approvalType === 'question' &&
          event.threadId !== focus && typeof event.detail === 'string' && event.detail.includes('[ask_parent] ')) {
        const parent = opened.get(focus)
        if (parent && prepareTasks?.activeChildren && !parent.info.parentID) {
          void prepareTasks.activeChildren(parent, []).then(children => {
            if (focus === parent.thread && children.some(child => child.id === event.threadId))
              return readForms(parent, true, children, event.threadId)
          }).catch(() => {})
        }
      }
      if (event.type === 'approval.requested' && event.approvalType !== 'question' &&
          event.threadId !== focus) {
        const parent = opened.get(focus)
        if (parent && prepareTasks?.activeChildren && !parent.info.parentID) {
          void prepareTasks.activeChildren(parent, []).then(children => {
            if (focus === parent.thread && children.some(child => child.id === event.threadId))
              return readPermissions(parent, true, children, event.threadId)
          }).catch(() => {})
        }
      }
      if (event.type === 'approval.resolved' && event.approvalId) {
        for (const [threadId, state] of permissionStates) {
          const perm = state.perms.get(event.approvalId)
          if (!perm) continue
          const owner = perm.metadata?.childThreadID || perm.metadata?.ownerThreadID
          if (owner && event.threadId && owner !== event.threadId) continue
          const parent = opened.get(threadId)
          if (parent) settlePermission(parent, event.approvalId)
        }
      }
      const replyId = event.type === 'approval.resolved' ? event.approvalId
        : event.type === 'user.message' ? event.questionReplyId : undefined
      if (replyId) {
        for (const [threadId, state] of questionStates) {
          const form = state.forms.get(replyId)
          if (form?.[questionChild] !== event.threadId) continue
          const parent = opened.get(threadId)
          if (!parent) continue
          settleForm(parent, replyId, event.type === 'user.message' || event.decision === 'accept' ? 'replied' : 'cancelled')
        }
      }
      if (!row) return
      probeQuestion(row, event)
      if (event.type === 'approval.requested') {
        if (event.approvalType === 'question') {
          const form = codexQuestionForm(row, event)
          if (form) {
            const state = questions(row)
            state.revision++
            if (!state.forms.has(form.id)) {
              state.forms.set(form.id, form)
              emit(row, 'form.created', { form })
            }
          }
        } else {
          const perm = buildPermission(row, event)
          if (perm) {
            const state = permissions(row)
            state.revision++
            if (!state.perms.has(perm.id)) {
              state.perms.set(perm.id, perm)
              emit(row, 'permission.asked', perm)
            }
          }
        }
        return
      }
      if (event.type === 'approval.resolved') {
        settleForm(row, event.approvalId, event.decision === 'accept' ? 'replied' : 'cancelled')
        if (row.thread === focus && isCodexQuestionId(event.approvalId)) scheduleRefresh()
        return
      }
      if (event.type === 'turn.started') {
        for (const id of [...(questionStates.get(row.thread)?.forms.keys() ?? [])]) {
          const form = questionStates.get(row.thread)?.forms.get(id)
          if (form && !form[questionChild] && isCodexQuestionId(id)) settleForm(row, id, 'cancelled')
        }
      }
      // Delivery receipts must land even while a local turn is running: steering
      // a queued card into that turn is exactly when the card has to clear.
      if (row.thread === focus) {
        if (event.type === 'message.delta' || event.type?.startsWith('tool.')) scheduleRefresh(5000)
        if (['usage.updated', 'context.compaction', 'turn.completed'].includes(event.type)) scheduleContext()
        if (['thread.started', 'user.message', 'turn.started', 'turn.completed', 'plan.updated', 'thread.history.changed'].includes(event.type)) scheduleRefresh()
      }
      if (event.type === 'user.message') {
        if (event.questionReplyId) {
          const key = questionReplyKey(event.questionReplyId)
          settleForm(row, event.questionReplyId, 'replied')
          if (key) settleForm(row, 'desktop-question:' + key, 'replied')
        }
        handleUserMessage(row, event)
        return
      }
      if (event.type === 'queue.updated') { scheduleReconcile(row); return }
      if (event.type === 'turn.started' && typeof event.requestId === 'string' && event.requestId) {
        const inboxID = runeInboxId(row.info.id, event.requestId, true) ?? event.requestId
        remember(deliveryEvidence, inboxKey(row, inboxID), 1024)
        noteDelivered(row, inboxID)
        scheduleReconcile(row)
      }
      if (live.running.has(row.info.id)) return
      if (event.type === 'thread.title.updated') {
        row.info.title = event.title
        emit(row, 'renamed', { title: event.title })
      } else if (event.type === 'turn.started') {
        row.remoteTurnId = event.turnId
        update(row, 'running')
        emitHistory(row, event)
        scheduleReconcile(row)
      } else if (event.type === 'turn.completed') {
        if (row.remoteTurnId && event.turnId && row.remoteTurnId !== event.turnId) return
        delete row.remoteTurnId
        update(row, event.status, false, Date.parse(event.createdAt))
        emitHistory(row, event)
        if (row.thread === focus) scheduleRefresh()
        scheduleReconcile(row)
      } else if (['model.changed', 'thread.settings.updated', 'thread.history.changed'].includes(event.type)) {
        if (event.type === 'thread.history.changed') { emitHistory(row, event); scheduleReconcile(row) }
        if (row.thread === focus) scheduleRefresh()
      }
    })
  }
  function attach(stream) {
    streams.add(stream)
    scheduleRecent(0)
    live.attach(stream)
    for (const row of opened.values()) {
      for (const info of activeChildren.get(row.thread)?.values() ?? [])
        stream.sendEvent({ id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'experimental.job.updated',
          created: Date.now(), location: row.info.location, data: { sessionID: row.info.id, info } })
      for (const perm of permissionStates.get(row.thread)?.perms.values() ?? [])
        stream.sendEvent({ id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'permission.asked',
          created: Date.now(), location: row.info.location, data: { sessionID: row.info.id, ...perm } })
      for (const form of questionStates.get(row.thread)?.forms.values() ?? [])
        stream.sendEvent({ id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'form.created',
          created: Date.now(), location: row.info.location, data: { sessionID: row.info.id, form } })
    }
    start()
    scheduleRefresh()
    scheduleContext()
    stream.once('close', () => {
      streams.delete(stream)
      if (!streams.size) stop()
    })
  }
  function stop() {
    connected = false
    pendingReads.clear()
    clearTimeout(recentTimer)
    recentTimer = undefined
    for (const timer of questionProbes.values()) clearTimeout(timer)
    questionProbes.clear()
    clearTimeout(reconnect)
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    clearTimeout(contextTimer)
    contextTimer = undefined
    refreshRead?.abort()
    contextRead?.abort()
    for (const timer of reconcileTimers.values()) clearTimeout(timer)
    reconcileTimers.clear()
    reconcileReads.clear()
    const conn = socket
    socket = undefined
    conn?.close()
  }
  return { ...live, attach, select, setFocus, markViewed, notifyPinned, readForms, submitForm, includeRecentReplies, noteHistoryPage,
    prompt: (row, input) => live.prompt(row, input, handleUserMessage, probeQuestion),
    readPermissions, submitPermission, settlePermission, activeJobs,
    queueChanged: scheduleReconcile, close() {
    stop(); opened.clear(); inboxKnown.clear()
    seenEvents.clear(); deliveredInbox.clear(); deliveryEvidence.clear(); historyEmitted.clear()
    questionStates.clear(); permissionStates.clear()
    timelines.clear(); projectedUsers.clear()
    childReads.clear()
    activeChildren.clear()
    streams.clear(); live.close()
  } }
}
