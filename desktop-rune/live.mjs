import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { attachment, modelRef, reasoning, toolEvents } from './gateway.mjs'
import { historyMessageId, runeAssistantId, runeInboxId, runeRequestId } from './scope.mjs'
import { codexQuestionForm } from './questions.mjs'
import { dispatchActionOfEvent } from './events.mjs'

export async function bodyOf(req, limit = 145 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求过大')
    chunks.push(chunk)
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

// Existing CMC threads already have an owner. Stream their events directly
// into the native timeline without creating a second OpenCode conversation.
export function liveSessions(api, invalidate) {
  const running = new Map(), listeners = new Set(), receipts = new Map(), bindings = new Set()
  const selections = new Map(), queuedPayloads = new Map(), streamedSteps = new Set()
  function rememberReceipt(key, submitted) {
    receipts.set(key, submitted)
    if (receipts.size > 2048) receipts.delete(receipts.keys().next().value)
  }
  function selectedSettings(row, settings) {
    return { ...settings, ...api.readSelection?.(row.thread) }
  }
  // `announce` marks a user-driven switch. Session reads only learn the
  // baseline: reporting that as `session.model.selected` makes the desktop
  // timeline claim a switch on every launch/restore.
  function select(row, source, { announce = false } = {}) {
    const settings = selectedSettings(row, source)
    const sessionID = row.info.id
    const agent = settings.mode === 'plan' ? 'plan' : 'build'
    row.info.agent = agent
    if (!settings.model) { delete row.info.model; return }
    const model = modelRef({ model: settings.displayModel || settings.model, harness: row.agent }, settings.effort)
    row.info.model = model
    const previous = selections.get(sessionID)
    if (previous && previous.model.id === model.id && previous.model.variant === model.variant && previous.agent === agent) return
    selections.set(sessionID, { model, agent })
    if (!previous && !announce) return
    const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'session.model.selected',
      created: Date.now(), location: row.info.location, data: { sessionID, model, agent } }
    for (const stream of listeners) stream.sendEvent(event)
  }
  async function choose(row, method, choice) {
    const { settings } = await api.history(row.thread, 1)
    if (settings?.readOnly || !settings?.model) throw new Error('该会话只读，或无法确认原模型')
    if (method === 'model') {
      const selected = choice.model
      const model = (await api.models(settings.model)).find(m => m.harness === row.agent &&
        modelRef(m).providerID === selected?.providerID && modelRef(m).id === (selected.id ?? selected.modelID))
      if (!model) throw new Error('会话所属助手没有此模型')
      api.saveSelection(row.thread, { model: model.model, displayModel: model.model, effort: reasoning(model, selected.variant) ?? null })
    } else {
      if (!['plan', 'build'].includes(choice.agent)) throw new Error('仅支持 Build 和 Plan 模式')
      api.saveSelection(row.thread, { mode: choice.agent === 'plan' ? 'plan' : 'default' })
    }
    select(row, settings, { announce: true })
    return { model: row.info.model, agent: row.info.agent }
  }
  function attach(stream) {
    listeners.add(stream)
    stream.once('close', () => listeners.delete(stream))
  }
  async function prompt(row, input, onUserMessage, probeQuestion) {
    const sessionID = row.info.id
    const inboxID = input.id || 'msg_' + randomUUID().replaceAll('-', '')
    if (typeof inboxID !== 'string' || !/^msg_[\w-]{1,90}$/.test(inboxID)) throw new Error('消息标识无效')
    const key = sessionID + '/' + inboxID
    if (receipts.has(key)) return receipts.get(key)
    if (row.info.parentID || !row.info.location.directory) throw new Error('该会话不支持直接发送')
    const localBusy = running.has(sessionID)
    const stop = new AbortController()
    const detach = new AbortController()
    bindings.add(detach)
    const cancel = AbortSignal.any([stop.signal, detach.signal])
    const runner = {
      abort() { stop.abort(new Error('用户停止')) },
      detach() { detach.abort() },
    }
    if (!localBusy) running.set(sessionID, runner)
    const submitted = { data: { id: inboxID } }
    let started = false
    let executionStarted = false
    let directDelivery = false
    let suppressStream = false
    let assistantMessageID = runeAssistantId(inboxID)
    const emit = (type, data = {}) => {
      const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type, created: Date.now(),
        location: row.info.location, data: { sessionID, ...data } }
      for (const stream of listeners) stream.sendEvent(event)
    }
    const part = (type, data) => emit('session.' + type, { assistantMessageID, ...data })
    let text = '', ordinal = 0, textPhase, textKey
    const endText = () => {
      if (!text) return
      part('text.ended', { ordinal, text, ...(textPhase && { native: { phase: textPhase } }) })
      text = ''
      ordinal++
    }
    const prompts = new Set([inboxID])
    runner.userDelivered = messageID => {
      if (prompts.has(messageID)) return
      prompts.add(messageID)
      if (started) {
        endText()
        part('step.ended', { finish: 'stop', eventCreated: Date.now() })
      }
      assistantMessageID = historyMessageId(sessionID, 'assistant', [messageID, 0])
      started = false
      ordinal = 0
      textKey = undefined
      textPhase = undefined
    }
    function finish(error) {
      bindings.delete(detach)
      if (running.get(sessionID) === runner) running.delete(sessionID)
      runner.onSettled?.()
      invalidate()
      // The observer clears the card on the gateway's user.message receipt;
      // this only backstops a missed stream event after a clean finish. On
      // error the card stays so the message can be retried from the queue.
      if (directDelivery && !error) emit('session.inbox.delivered', { inboxID })
      if (detach.signal.aborted) return
      if (started) {
        endText()
        if (error && !stop.signal.aborted) {
          part('text.started', { ordinal })
          part('text.ended', { ordinal, text: error.message })
        }
        const completed = Date.now()
        row.contextStep = { id: assistantMessageID, completed }
        part('step.ended', { finish: error ? 'error' : 'stop', files: [], eventCreated: completed })
      }
      if (!suppressStream && directDelivery) {
        if (stop.signal.aborted && executionStarted) emit('session.execution.interrupted', { reason: 'user' })
        else if (error && !stop.signal.aborted) emit('session.execution.failed', { error: { message: error.message } })
        else if (executionStarted) emit('session.execution.succeeded')
      }
      if (directDelivery) emit('session.history.changed')
    }
    try {
      const { settings: source, status } = await api.history(row.thread, 1)
      const settings = selectedSettings(row, source)
      if (source?.readOnly || !source?.model) throw new Error('该会话只读，或无法确认原模型')
      const files = input.files ?? []
      const paths = new Set((input.metadata?.attachments ?? []).map(f => f.path))
      const attachments = []
      for (const file of files) {
        if (file.uri?.startsWith('file:')) paths.add(fileURLToPath(file.uri))
        else attachments.push(attachment(file))
      }
      // Keep referenced paths under the harness's normal filesystem permissions.
      const textInput = [input.text?.trim(), ...Array.from(paths, p => '@' + JSON.stringify(p))].filter(Boolean).join('\n')
      if (!textInput && !attachments.length) throw new Error('消息为空')
      let model = settings.model, effort = settings.effort
      const selection = input.model ?? input.metadata?.model
      const original = modelRef({ model: settings.displayModel || model, harness: row.agent }, effort)
      const agent = input.agent ?? input.metadata?.agent ?? row.info.agent ?? 'build'
      const unchanged = !selection || (selection.providerID === original.providerID &&
        (selection.modelID ?? selection.id) === original.id && selection.variant === original.variant)
      if (!unchanged || !effort || agent === 'plan') {
        const choice = selection ?? original
        const selected = (await api.models(model)).find(m => m.harness === row.agent &&
          choice.providerID === modelRef(m).providerID && modelRef(m).id === (choice.modelID ?? choice.id))
        if (!selected && !unchanged) throw new Error('请在原助手下选择模型，切换助手请新建会话')
        if (agent === 'plan' && selected?.supportsPlanMode === false) throw new Error('该助手不支持 Plan 模式')
        if (selected) {
          model = selected.model
          effort = reasoning(selected, choice.variant)
        }
      }
      cancel.throwIfAborted()
      const mode = agent === 'plan' ? 'plan' : 'default'
      const steer = input.steer === true || input.guide === true || input.delivery === 'guide' ||
        input.metadata?.steer === true || input.metadata?.delivery === 'guide'
      const requestId = runeRequestId(sessionID, inboxID)
      const inboxItem = delivery => ({ type: 'user', delivery, payload: { text: textInput, files } })
      const busy = localBusy || status === 'running' || status === 'waiting_approval'
      if (busy && !steer) {
        const { images, files: stored } = await api.upload(attachments, cancel)
        cancel.throwIfAborted()
        const queued = await api.request('/api/threads/' + encodeURIComponent(row.thread) + '/queue', {
          id: requestId, text: textInput, mode,
          ...(model && { model }), ...(effort && { effort }), images, files: stored,
        }, {}, cancel)
        if (!queued?.message) throw new Error('网关未确认排队结果')
        rememberReceipt(key, submitted)
        queuedPayloads.set(sessionID + '/' + inboxID, files)
        if (queuedPayloads.size > 256) queuedPayloads.delete(queuedPayloads.keys().next().value)
        emit('session.inbox.enqueued', { inboxID, item: inboxItem('queue') })
        bindings.delete(detach)
        if (running.get(sessionID) === runner) running.delete(sessionID)
        invalidate()
        return submitted
      }
      // A guide joins the existing execution. Its original stream owns the new step.
      const suppress = () => {
        suppressStream = true
        if (running.get(sessionID) === runner) running.delete(sessionID)
      }
      if (busy) suppress()
      const startExecution = () => {
        if (executionStarted) return
        executionStarted = true
        emit('session.execution.started')
        emit('session.user.message', { messageID: inboxID, text: textInput, files, time: { created: Date.now() } })
      }
      const start = () => {
        if (started) return
        started = true
        streamedSteps.add(assistantMessageID)
        if (streamedSteps.size > 1024) streamedSteps.delete(streamedSteps.values().next().value)
        startExecution()
        part('step.started', { agent, model: modelRef({ model, harness: row.agent }, effort), started: Date.now() })
      }
      const toolSteps = new Map()
      const tools = toolEvents((phase, tool) => {
        const { id, name, input, result, metadata } = tool
        const owner = toolSteps.get(id) ?? assistantMessageID
        if (owner === assistantMessageID) {
          start()
          endText()
        }
        if (phase === 'called') {
          toolSteps.set(id, assistantMessageID)
          part('tool.input.started', { id, name })
          part('tool.called', { id, name, input, executed: true })
        } else {
          toolSteps.delete(id)
          part('tool.' + phase, { assistantMessageID: owner, id, executed: true, ...(metadata && { metadata }),
            ...(phase === 'success' ? { content: [{ type: 'text', text: result }] } : { error: { message: result } }) })
        }
      })
      const dispatchItems = new Set()
      const turn = Promise.resolve().then(() => api.turn({
        threadId: row.thread, text: textInput, model, effort, mode, attachments,
        projectPath: row.info.location.directory, signal: cancel,
        detachSignal: detach.signal, interruptSignal: stop.signal,
        ...(steer && { steer: true }), requestId,
        onText(delta, phase, key) {
          if (suppressStream) return
          start()
          if (text && key !== textKey) endText()
          // Capture the phase only when the segment starts, mirroring
          // events.mjs: a phase that first appears mid-segment must not make
          // text.ended (or a later history refresh) gain a label the started
          // event never carried.
          if (!text) textPhase = phase === 'commentary' || phase === 'final_answer' ? phase : undefined
          textKey = key
          if (!text) part('text.started', { ordinal, ...(textPhase && { native: { phase: textPhase } }) })
          text += delta
          part('text.delta', { ordinal, delta })
        },
        onQueued() {
          emit('session.inbox.enqueued', { inboxID, item: inboxItem('queue') })
        },
        onSteered: suppress,
        handlesQuestion: event => Boolean(codexQuestionForm(row, event)),
        onEvent(event) {
          if (suppressStream) return
          probeQuestion?.(row, event)
          if (event.type === 'user.message' && event.requestId !== requestId && event.status !== 'queued')
            onUserMessage?.(row, event)
          if (event.type === 'turn.started') startExecution()
          if (event.type === 'tool.started' && dispatchActionOfEvent(event)) {
            runner.showTaskCards = true
            if (event.itemId) dispatchItems.add(event.itemId)
            start()
            return
          }
          if (dispatchItems.has(event.itemId)) return
          tools(event)
        },
      }))
      directDelivery = true
      rememberReceipt(key, submitted)
      emit('session.inbox.enqueued', { inboxID, item: inboxItem('steer') })
      void turn.then(() => finish(), finish)
      return submitted
    } catch (error) {
      finish(error)
      if (detach.signal.aborted) return submitted
      throw error
    }
  }
  async function inbox(row, inboxID) {
    const { messages = [] } = await api.request('/api/threads/' + encodeURIComponent(row.thread) + '/queue')
    const visibleID = id => runeInboxId(row.info.id, id, true) ?? id
    if (inboxID !== undefined) return messages.find(message => visibleID(message.id) === inboxID)?.id ?? inboxID
    return messages.map(message => {
      const id = visibleID(message.id)
      const cachedFiles = queuedPayloads.get(row.info.id + '/' + id)
      return {
        id, type: 'user', delivery: 'queue',
        payload: {
          text: message.text ?? '',
          ...(cachedFiles?.length ? { files: cachedFiles } : (message.images?.length || message.files?.length) && {
            files: [
              ...(message.images ?? []).map(image => ({ type: 'file', name: image.name, ...(image.mime && { mime: image.mime }) })),
              ...(message.files ?? []).map(file => ({ type: 'file', name: file.name, ...(file.mime && { mime: file.mime }) })),
            ],
          }),
        },
      }
    })
  }
  function forget(sessionID) {
    selections.delete(sessionID)
    for (const key of [...receipts.keys()]) if (key.startsWith(sessionID + '/')) receipts.delete(key)
    for (const key of [...queuedPayloads.keys()]) if (key.startsWith(sessionID + '/')) queuedPayloads.delete(key)
    const runner = running.get(sessionID)
    if (runner) {
      runner.detach?.()
      running.delete(sessionID)
    }
  }
  async function interrupt(row) {
    const runner = running.get(row.info.id)
    if (runner) {
      runner.abort()
      return { interrupted: true }
    }
    if (row.status !== 'running' && row.status !== 'waiting_approval')
      throw Object.assign(new Error('该会话没有正在运行的回合'), { statusCode: 409 })
    const conflict = message => Object.assign(new Error(message), { statusCode: 409 })
    // The gateway HTTP interrupt route only accepts Codex threads; the WS
    // turn.interrupt command covers every harness (the same command the
    // transport uses for a locally owned turn).
    if (typeof api.connect === 'function') {
      try {
        await new Promise((resolve, reject) => {
          let conn
          try {
            conn = api.connect(new URLSearchParams({ streamThread: row.thread, activityDetails: 'deferred' }))
          } catch (error) { reject(error); return }
          const payload = JSON.stringify({
            type: 'turn.interrupt', threadId: row.thread, requestId: randomUUID(),
            ...(row.remoteTurnId && { expectedTurnId: row.remoteTurnId }),
          })
          let done = false
          const finish = () => {
            if (done) return
            done = true
            try { conn.close?.() } catch { /* already closed */ }
            resolve()
          }
          const fail = error => {
            if (done) return
            done = true
            try { conn.close?.() } catch { /* already closed */ }
            reject(error)
          }
          try {
            if (conn.readyState === 1) { conn.send(payload); finish(); return }
          } catch { /* fall through to the open listener */ }
          conn.on?.('open', () => {
            try { conn.send(payload) } catch { /* reported by the timer below */ }
            finish()
          })
          conn.on?.('error', fail)
          const timer = setTimeout(() => fail(new Error('中断请求超时')), 5000)
          timer.unref?.()
        })
        return { interrupted: true }
      } catch { /* fall through to the HTTP route */ }
    }
    if (typeof api.request === 'function') {
      try {
        await api.request('/api/threads/' + encodeURIComponent(row.thread) + '/interrupt', {})
        return { interrupted: true }
      } catch { /* reported below */ }
    }
    throw conflict('无法中断该回合：网关未确认中断请求')
  }
  return {
    attach, prompt, running, select, choose, inbox, forget, interrupt,
    ownsStep: id => streamedSteps.has(id),
    close() {
      // Window close / disconnect only unbinds local listeners; it must not stop
      // a turn still running in the gateway.
      for (const entry of running.values()) entry.detach()
      for (const detach of bindings) detach.abort()
      bindings.clear()
      running.clear()
      listeners.clear()
    },
  }
}
