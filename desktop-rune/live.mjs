import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { attachment, modelRef, reasoning, toolEvents } from './gateway.mjs'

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
  const selections = new Map(), queuedPayloads = new Map()
  function rememberReceipt(key, submitted) {
    receipts.set(key, submitted)
    if (receipts.size > 2048) receipts.delete(receipts.keys().next().value)
  }
  function select(row, settings) {
    if (!settings?.model) return
    const sessionID = row.info.id
    const model = modelRef({ model: settings.displayModel || settings.model, harness: row.agent }, settings.effort)
    row.info.model = model
    row.info.agent = settings.mode === 'plan' ? 'plan' : 'build'
    const previous = selections.get(sessionID)
    if (previous?.data.model.id === model.id && previous.data.model.variant === model.variant) return
    const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'session.model.selected',
      created: Date.now(), location: row.info.location, data: { sessionID, model } }
    selections.set(sessionID, event)
    for (const stream of listeners) stream.sendEvent(event)
  }
  function attach(stream) {
    listeners.add(stream)
    for (const event of selections.values()) stream.sendEvent(event)
    stream.once('close', () => listeners.delete(stream))
  }
  async function prompt(row, input) {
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
    const assistantMessageID = 'msg_' + randomUUID().replaceAll('-', '')
    const emit = (type, data = {}) => {
      const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type, created: Date.now(),
        location: row.info.location, data: { sessionID, ...data } }
      for (const stream of listeners) stream.sendEvent(event)
    }
    const part = (type, data) => emit('session.' + type, { assistantMessageID, ...data })
    let text = '', ordinal = 0
    const endText = () => {
      if (!text) return
      part('text.ended', { ordinal, text })
      text = ''
      ordinal++
    }
    const tools = toolEvents((phase, tool) => {
      endText()
      const { id, name, input, result } = tool
      if (phase === 'called') {
        part('tool.input.started', { id, name })
        part('tool.called', { id, name, input, executed: true })
      } else {
        part('tool.' + phase, { id, executed: true,
          ...(phase === 'success' ? { content: [{ type: 'text', text: result }] } : { error: { message: result } }) })
      }
    })
    function finish(error) {
      bindings.delete(detach)
      if (running.get(sessionID) === runner) running.delete(sessionID)
      invalidate()
      if (detach.signal.aborted) return
      if (!started) return
      endText()
      if (error && !stop.signal.aborted) {
        part('text.started', { ordinal })
        part('text.ended', { ordinal, text: error.message })
      }
      part('step.ended', { finish: error ? 'error' : 'stop', files: [] })
      if (stop.signal.aborted) emit('session.execution.interrupted', { reason: 'user' })
      else if (error) emit('session.execution.failed', { error: { message: error.message } })
      else emit('session.execution.succeeded')
    }
    try {
      const { settings, status } = await api.history(row.thread, 1)
      if (settings?.readOnly || !settings?.model) throw new Error('该会话只读，或无法确认原模型')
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
          choice.providerID === original.providerID && modelRef(m).id === (choice.modelID ?? choice.id))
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
      const requestId = 'rune-' + sessionID + '-' + inboxID
      const inboxItem = delivery => ({ type: 'user', delivery, payload: { text: textInput, files } })
      const busy = localBusy || status === 'running' || status === 'waiting_approval'
      if (busy && !steer) {
        const { images, files: stored } = await api.upload(attachments, cancel)
        cancel.throwIfAborted()
        const queued = await api.request('/api/threads/' + encodeURIComponent(row.thread) + '/queue', {
          id: inboxID, text: textInput, mode,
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
      const turn = Promise.resolve().then(() => api.turn({
        threadId: row.thread, text: textInput, model, effort, mode, attachments,
        projectPath: row.info.location.directory, signal: cancel,
        detachSignal: detach.signal, interruptSignal: stop.signal,
        ...(steer && { steer: true }), requestId,
        onText(delta) {
          if (!text) part('text.started', { ordinal })
          text += delta
          part('text.delta', { ordinal, delta })
        },
        onQueued() {
          emit('session.inbox.enqueued', { inboxID, item: inboxItem('queue') })
        },
        onEvent: tools,
      }))
      started = true
      rememberReceipt(key, submitted)
      emit('session.inbox.enqueued', { inboxID, item: inboxItem('steer') })
      emit('session.execution.started')
      emit('session.inbox.delivered', { inboxID })
      part('step.started', { agent, model: modelRef({ model, harness: row.agent }, effort), started: Date.now() })
      void turn.then(() => finish(), finish)
      return submitted
    } catch (error) {
      finish(error)
      if (detach.signal.aborted) return submitted
      throw error
    }
  }
  async function inbox(row) {
    const { messages = [] } = await api.request('/api/threads/' + encodeURIComponent(row.thread) + '/queue')
    return messages.map(message => {
      const cachedFiles = queuedPayloads.get(row.info.id + '/' + message.id)
      return {
        id: message.id, type: 'user', delivery: 'queue',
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
  return {
    attach, prompt, running, select, inbox,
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
