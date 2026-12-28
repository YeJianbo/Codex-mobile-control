import { randomUUID } from 'node:crypto'

const CONFIRM_MS = 45000
const RECOVERY_MS = 45000
const RESUME_MS = 15000
const RETRY_MS = 300

const isSuccess = status => status === 'completed' || status === 'ok' || status === 'success'
const abortError = reason => reason instanceof Error ? reason
  : Object.assign(new Error(typeof reason === 'string' && reason ? reason : 'CMC 已取消'), { name: 'AbortError' })

export async function readEvents(request, threadId, turns, signal) {
  const base = '/api/threads/' + encodeURIComponent(threadId) + '/events?turns=' + turns + '&activityDetails='
  try {
    return await request(base + 'full', undefined, {}, signal)
  } catch (error) {
    // Older gateways reject the full projection during a rolling upgrade.
    if (error.status !== 400) throw error
    return request(base + 'per-event', undefined, {}, signal)
  }
}

// Transport for one CMC submission. The caller owns HTTP uploads; this module
// owns the WebSocket stream, reconnect/replay, queue receipts and explicit stop.
export function sendTurn(connect, input = {}, request) {
  const requestId = input.requestId || randomUUID()
  const signal = input.signal
  const detachSignal = input.detachSignal
  const interruptSignal = input.interruptSignal
  const images = input.images ?? []
  const files = input.files ?? []
  const steer = input.steer === true || input.guide === true || input.delivery === 'guide'
  const explicitInterrupt = input.interrupt === true
  let threadId = input.threadId || ''
  let turnId = input.expectedTurnId || ''
  const command = {
    requestId,
    ...(input.model !== undefined && { model: input.model }),
    ...(input.effort !== undefined && { effort: input.effort }),
    ...(input.projectPath !== undefined && { projectPath: input.projectPath }),
    ...(input.mode !== undefined && { mode: input.mode }),
    ...(input.fast !== undefined && { fast: input.fast }),
    ...(input.replaceTurnId && { replaceTurnId: input.replaceTurnId }),
    ...(input.keepAttachmentPaths && { keepAttachmentPaths: input.keepAttachmentPaths }),
    ...(input.permission != null && input.permission !== '' && { permission: input.permission }),
    ...(images.length && { images }),
    ...(files.length && { files }),
    ...(threadId
      ? { type: 'turn.start', threadId, text: input.text ?? '', ...(!steer && !input.replaceTurnId && { queueIfBusy: true }) }
      : { type: 'thread.start', initialText: input.text ?? '' }),
  }

  return new Promise((resolve, reject) => {
    let socket = null
    let generation = 0
    let finished = false
    let dispatched = false
    let accepted = false
    let queued = false
    let queueId
    let recovering = false
    let recoveryDeadline = 0
    let confirmTimer = null
    let resumeTimer = null
    let retryTimer = null
    let recoveryTimer = null
    let retryDelay = 0
    let lastEventId = ''
    let persistence = Promise.resolve()
    let threadNotified = false
    const seen = new Set()
    const parts = new Map()
    let emittedAny = false
    const localAbort = new AbortController()
    const confirmDeadline = Date.now() + CONFIRM_MS

    function rememberEventId(id) {
      if (!id || seen.has(id)) return false
      seen.add(id)
      if (seen.size > 4096) seen.delete(seen.values().next().value)
      return true
    }

    function cleanup() {
      generation++
      clearTimeout(confirmTimer); confirmTimer = null
      clearTimeout(resumeTimer); resumeTimer = null
      clearTimeout(retryTimer); retryTimer = null
      clearTimeout(recoveryTimer); recoveryTimer = null
      detachSignal?.removeEventListener('abort', onDetach)
      interruptSignal?.removeEventListener('abort', onInterrupt)
      signal?.removeEventListener('abort', onAbort)
      if (!localAbort.signal.aborted) localAbort.abort()
      if (socket) {
        const ws = socket
        socket = null
        try { ws.close() } catch {}
      }
    }

    function finish(error) {
      if (finished) return
      finished = true
      cleanup()
      if (error) reject(error)
      else Promise.resolve(persistence).then(value => resolve(value), () => resolve(undefined))
    }

    function adoptThread(id) {
      if (!id || threadId === id || threadId) return
      threadId = id
      if (socket?.readyState === 1)
        socket.send(JSON.stringify({ type: 'thread.focus', threadId, requestId: randomUUID() }))
      if (!threadNotified) {
        threadNotified = true
        persistence = Promise.resolve().then(() => input.onThread?.(id)).catch(error => { finish(error) })
      }
    }

    function emitText(text, phase, key) {
      if (!text || finished) return
      emittedAny = true
      try { input.onText?.(text, phase, key) }
      catch (error) { finish(error) }
    }

    function applyDelta(e) {
      const key = e.itemId ?? e.phase ?? ''
      const prior = parts.get(key)
      const previous = prior?.text ?? ''
      const phase = e.phase ?? prior?.phase
      const next = e.textComplete || e.textSnapshot ? e.text : previous + e.text
      const delta = next.startsWith(previous) ? next.slice(previous.length) : '\n' + next
      if (delta) emitText((!previous && parts.size ? '\n\n' : '') + delta, phase, key)
      parts.set(key, { text: next, phase, key })
    }

    // History folds consecutive deltas into one event whose eventId belongs to
    // the first fragment. Reconcile the longer text even when that id was seen.
    function reconcileHistoryDelta(e) {
      const key = e.itemId ?? e.phase ?? ''
      const text = e.text
      if (typeof text !== 'string' || !text) return
      const prior = parts.get(key)
      const previous = prior?.text ?? ''
      const phase = e.phase ?? prior?.phase
      if (text === previous) return
      if (previous && previous.startsWith(text)) return
      if (text.startsWith(previous)) {
        const missing = text.slice(previous.length)
        if (missing) emitText((!previous && parts.size ? '\n\n' : '') + missing, phase, key)
        parts.set(key, { text, phase, key })
        return
      }
      if ([...parts.values()].some(part => part.text === text)) return
      emitText('\n' + text, phase, key)
      parts.set(key, { text, phase, key })
    }

    // Some harnesses finish with the final reply only on turn.completed (or a
    // longer snapshot there). Emit only the part that was not streamed yet.
    function supplementFinal(text) {
      if (typeof text !== 'string' || !text) return
      const entries = [...parts.values()].filter(entry => entry.phase !== 'commentary')
      if (entries.some(entry => entry.text === text || (entry.text && entry.text.endsWith(text)))) return
      let prefixEntry
      for (const entry of entries) {
        if (entry.text && text.startsWith(entry.text) && (!prefixEntry || entry.text.length > prefixEntry.text.length))
          prefixEntry = entry
      }
      if (prefixEntry) {
        const missing = text.slice(prefixEntry.text.length)
        if (missing) emitText(missing, prefixEntry.phase ?? 'final_answer', prefixEntry.key)
        prefixEntry.text = text
        return
      }
      if (entries.some(entry => entry.text.includes(text))) return
      const separator = parts.size > 0 && emittedAny ? '\n\n' : ''
      emitText(separator + text, 'final_answer', 'final_answer')
    }

    function handleCompleted(e) {
      if (!isSuccess(e.status)) return finish(new Error('CMC 任务结束于 ' + e.status))
      supplementFinal(e.text)
      if (!finished) finish()
    }

    function processEvent(e) {
      if (finished) return
      if (e.turnId && !turnId) turnId = e.turnId
      try { input.onEvent?.(e) }
      catch (error) { return finish(error) }
      if (finished) return
      if (e.type === 'approval.requested' && !input.handlesQuestion?.(e)) {
        try { input.onText?.('\n待处理请求，请打开 /cmc-approvals。\n') }
        catch (error) { return finish(error) }
        if (finished) return
      }
      if (e.type === 'error' && !e.willRetry) return finish(new Error(e.message || 'CMC 执行失败'))
      if (e.type === 'message.delta' && typeof e.text === 'string' && e.text) applyDelta(e)
      if (e.type === 'turn.completed') handleCompleted(e)
    }

    function processHistoryEvent(e) {
      if (finished) return
      if (e.turnId && !turnId) turnId = e.turnId
      try { input.onEvent?.(e) }
      catch (error) { return finish(error) }
      if (finished) return
      if (e.type === 'error' && !e.willRetry) return finish(new Error(e.message || 'CMC 执行失败'))
      if (e.type === 'message.delta') reconcileHistoryDelta(e)
      if (e.type === 'turn.completed') handleCompleted(e)
    }

    function sendInterrupt() {
      if (!threadId || !turnId || queued) return
      const payload = JSON.stringify({
        type: 'turn.interrupt', threadId, requestId: randomUUID(), expectedTurnId: turnId,
      })
      if (socket && socket.readyState === 1) {
        try { socket.send(payload) } catch {}
        return
      }
      try {
        const control = connect(new URLSearchParams({
          activityDetails: 'deferred', ...(threadId && { streamThread: threadId }),
        }))
        control.on?.('open', () => {
          try { control.send(payload) } catch {}
          try { control.close() } catch {}
        })
        control.on?.('error', () => {})
        control.on?.('close', () => {})
      } catch {}
    }

    function cancelQueued() {
      if (!threadId || !queueId || !queued) return
      const route = '/api/threads/' + encodeURIComponent(threadId) + '/queue/' + encodeURIComponent(queueId)
      try { Promise.resolve(request?.(route, undefined, {}, undefined, 'DELETE')).catch(() => {}) } catch {}
    }

    function interruptAndFinish(reason) {
      if (finished) return
      if (queued && !turnId) cancelQueued()
      else sendInterrupt()
      finish(abortError(reason))
    }

    function onDetach() {
      if (finished) return
      finish()
    }
    function onInterrupt() {
      if (finished) return
      if (detachSignal?.aborted) return finish()
      interruptAndFinish((interruptSignal ?? signal)?.reason)
    }
    function onAbort() {
      if (finished) return
      if (detachSignal?.aborted) return finish()
      if (interruptSignal?.aborted || explicitInterrupt) return interruptAndFinish(signal?.reason)
      finish(abortError(signal?.reason))
    }

    function queryFor(resume) {
      const query = new URLSearchParams()
      if (threadId) query.set('streamThread', threadId)
      if (resume && lastEventId) query.set('lastEventId', lastEventId)
      return query
    }

    function onSocketDown(gen, error) {
      if (finished || gen !== generation) return
      generation++
      clearTimeout(resumeTimer); resumeTimer = null
      const ws = socket
      socket = null
      if (ws) { try { ws.close() } catch {} }
      if (!dispatched) {
        scheduleInitialOpen()
        return
      }
      startRecovery()
    }

    function openSocket(resume = false) {
      if (finished) return
      const gen = ++generation
      const sendNow = !resume && !dispatched
      let ws
      try {
        ws = connect(queryFor(resume))
      } catch (error) {
        if (gen === generation) onSocketDown(gen, error)
        return
      }
      socket = ws
      if (resume) {
        clearTimeout(resumeTimer)
        resumeTimer = setTimeout(() => {
          if (gen === generation && !finished) onSocketDown(gen, new Error('CMC 连接恢复超时'))
        }, RESUME_MS)
      }
      const onOpen = () => {
        if (finished || gen !== generation) return
        if (sendNow && !dispatched) {
          try {
            ws.send(JSON.stringify(command))
            dispatched = true
          } catch (error) {
            onSocketDown(gen, error)
          }
        }
      }
      ws.on('open', onOpen)
      ws.on('message', raw => {
        if (finished || gen !== generation) return
        handleRaw(raw)
      })
      ws.on('close', () => onSocketDown(gen))
      ws.on('error', error => onSocketDown(gen, error))
      if (ws.readyState === 1) onOpen()
    }

    function scheduleInitialOpen() {
      if (finished) return
      const remaining = confirmDeadline - Date.now()
      if (remaining <= 0) return finish(new Error('CMC 派发 45 秒未确认，请先在 CMC 核对会话状态'))
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (!finished) openSocket(false)
      }, Math.min(RETRY_MS, remaining))
    }

    function startRecovery() {
      if (finished) return
      clearTimeout(confirmTimer); confirmTimer = null
      clearTimeout(resumeTimer); resumeTimer = null
      if (!recoveryDeadline) recoveryDeadline = Date.now() + RECOVERY_MS
      if (socket) {
        const ws = socket
        socket = null
        try { ws.close() } catch {}
      }
      if (recovering) return
      recovering = true
      retryDelay = 0
      void runRecovery()
    }

    function retryRecovery() {
      if (finished) return
      const remaining = recoveryDeadline - Date.now()
      if (remaining <= 0) {
        const error = new Error('CMC 连接中断，恢复超时，请先在 CMC 核对会话状态')
        recovering = false
        recoveryDeadline = 0
        return finish(error)
      }
      const delay = Math.min(1500, RETRY_MS + (retryDelay += RETRY_MS))
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (!finished) void runRecovery()
      }, Math.min(delay, remaining))
    }

    async function lookupSubmission() {
      const route = `/api/threads/${encodeURIComponent(threadId || '_new')}/submission?requestId=${encodeURIComponent(requestId)}`
      const response = await request(route, undefined, {}, localAbort.signal)
      const submission = response?.submission
      if (!submission || typeof submission !== 'object') throw new Error('提交回执格式错误')
      return submission
    }

    async function recoverHistory() {
      if (!threadId) return { started: false, queued, done: false }
      const response = await readEvents(request, threadId, 24, localAbort.signal)
      if (finished) return { done: true, started: true, queued: false }
      const events = response?.events
      if (!Array.isArray(events)) throw new Error('历史记录格式错误')
      let ownIndex = -1
      let ownEvent
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]
        if (ev && ev.type === 'user.message' && ev.requestId === requestId) {
          ownIndex = i
          ownEvent = ev
        }
      }
      let startedNow = false
      if (ownEvent) {
        if (ownEvent.threadId) adoptThread(ownEvent.threadId)
        accepted = true
        startedNow = true
        if (ownEvent.turnId) turnId = turnId || ownEvent.turnId
        if (ownEvent.status === 'queued' && !ownEvent.turnId) {
          queued = true
          return { started: true, queued: true, done: false }
        }
        queued = false
        clearTimeout(confirmTimer); confirmTimer = null
      } else {
        for (const ev of events) {
          if (!ev || ev.requestId !== requestId) continue
          if (ev.threadId) adoptThread(ev.threadId)
          accepted = true
          startedNow = true
          if (ev.turnId) turnId = turnId || ev.turnId
        }
        if (turnId) {
          const index = events.findIndex(ev => ev && ev.turnId === turnId &&
            (ev.type === 'user.message' || ev.type === 'turn.started' || ev.type === 'message.delta' ||
              ev.type === 'tool.started' || ev.type === 'turn.completed'))
          if (index >= 0) { ownIndex = index; startedNow = true }
        }
        if (!startedNow) return { started: false, queued, done: false }
      }
      if (queued) return { started: startedNow, queued: true, done: false }
      if (ownIndex < 0) return { started: startedNow, queued: false, done: false }
      for (let i = ownIndex; i < events.length; i++) {
        if (finished) return { done: true, started: true, queued: false }
        const ev = events[i]
        if (!ev || typeof ev !== 'object') continue
        if (ev.threadId && ev.threadId !== threadId) continue
        if (i > ownIndex && ev.type === 'user.message' && ev.requestId !== requestId &&
          (!turnId || !ev.turnId || ev.turnId !== turnId)) break
        if (turnId && ev.turnId && ev.turnId !== turnId) continue
        if (!turnId && ev.turnId) turnId = ev.turnId
        if (ev.eventId && seen.has(ev.eventId)) {
          if (ev.type === 'message.delta') reconcileHistoryDelta(ev)
          continue
        }
        if (ev.eventId) rememberEventId(ev.eventId)
        if (i === ownIndex && ev.type === 'user.message') continue
        processHistoryEvent(ev)
      }
      return { started: startedNow, queued, done: finished }
    }

    async function runRecovery() {
      if (finished) return
      if (Date.now() >= recoveryDeadline) {
        recovering = false
        recoveryDeadline = 0
        return finish(new Error('CMC 连接中断，恢复超时，请先在 CMC 核对会话状态'))
      }
      try {
        if (!accepted) {
          const submission = await lookupSubmission()
          if (finished) return
          if (submission.state === 'failed') {
            recovering = false
            recoveryDeadline = 0
            return finish(new Error(submission.error || 'CMC 提交失败'))
          }
          if (submission.state === 'accepted') {
            accepted = true
            if (submission.threadId) adoptThread(submission.threadId)
            if (submission.queued && !turnId) queued = true
            clearTimeout(confirmTimer); confirmTimer = null
          } else if (submission.state === 'uncertain') {
            if (!threadId) {
              if (Date.now() >= recoveryDeadline) {
                recovering = false; recoveryDeadline = 0
                return finish(new Error(submission.error || 'CMC 提交结果尚未确认，请先在 CMC 核对会话状态'))
              }
              return retryRecovery()
            }
            const result = await recoverHistory()
            if (finished) return
            if (result.started) {
              accepted = true
              queued = Boolean(result.queued)
            } else {
              if (Date.now() >= recoveryDeadline) {
                recovering = false; recoveryDeadline = 0
                return finish(new Error(submission.error || 'CMC 提交结果尚未确认，请先在 CMC 核对会话状态'))
              }
              return retryRecovery()
            }
          } else {
            if (Date.now() >= recoveryDeadline) {
              recovering = false; recoveryDeadline = 0
              return finish(new Error(submission.error || 'CMC 提交状态确认超时，请先在 CMC 核对会话状态'))
            }
            return retryRecovery()
          }
        }
        if (!threadId) {
          if (Date.now() >= recoveryDeadline) {
            recovering = false; recoveryDeadline = 0
            return finish(new Error('CMC 会话编号尚未确认，请先在 CMC 核对提交状态'))
          }
          return retryRecovery()
        }
        const result = await recoverHistory()
        if (finished) return
        if (result.queued) queued = true
        recovering = false
        openSocket(true)
      } catch (error) {
        if (finished) return
        if (Date.now() >= recoveryDeadline) {
          recovering = false
          recoveryDeadline = 0
          return finish(new Error('CMC 连接中断，恢复超时：' + (error?.message || '无法确认任务状态')))
        }
        retryRecovery()
      }
    }

    function handleRaw(raw) {
      if (finished) return
      let e
      try { e = JSON.parse(String(raw)) } catch (error) { return finish(error) }
      if (!e || typeof e !== 'object') return
      if (e.type === 'connected') {
        clearTimeout(resumeTimer); resumeTimer = null
        recoveryDeadline = 0
        if (e.replayGap && threadId && accepted) void recoverHistory().catch(() => {})
        return
      }
      if (e.eventId) {
        if (!rememberEventId(e.eventId)) return
        lastEventId = e.eventId
      }
      if (e.requestId && e.requestId === requestId) {
        if (e.threadId) adoptThread(e.threadId)
        if (e.type === 'error' && !e.willRetry) return finish(new Error(e.message || 'CMC 提交失败'))
        if (e.type === 'message.queued') {
          accepted = true
          if (!turnId) queued = true
          queueId = e.queueId ?? queueId
          clearTimeout(confirmTimer); confirmTimer = null
          try {
            input.onQueued?.({ threadId, requestId, queueId, message: e.message || '', event: e })
          } catch (error) { return finish(error) }
          return
        }
        if (e.type === 'message.steered') {
          accepted = true
          queued = false
          clearTimeout(confirmTimer); confirmTimer = null
          input.onSteered?.()
          return
        }
        if (e.type === 'thread.started') return
        if (['user.message', 'turn.started', 'command.accepted'].includes(e.type)) {
          if (!threadId) return
          if (e.threadId && e.threadId !== threadId) return
          accepted = true
          if (e.type === 'user.message' || e.type === 'turn.started') {
            if (queued) queued = false
            if (e.turnId) turnId = turnId || e.turnId
          }
          clearTimeout(confirmTimer); confirmTimer = null
        }
      }
      if (!accepted || !threadId) return
      if (e.threadId !== threadId) return
      if (queued) return
      if (turnId && e.turnId && e.turnId !== turnId) return
      if (!turnId && e.turnId && !e.replayed) turnId = e.turnId
      processEvent(e)
    }

    if (detachSignal?.aborted) return resolve(undefined)
    if (signal?.aborted) return reject(abortError(signal.reason))
    if (interruptSignal?.aborted) return reject(abortError(interruptSignal.reason))

    detachSignal?.addEventListener('abort', onDetach, { once: true })
    interruptSignal?.addEventListener('abort', onInterrupt, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
    confirmTimer = setTimeout(() => {
      if (!finished && !accepted) finish(new Error('CMC 派发 45 秒未确认，请先在 CMC 核对会话状态'))
    }, CONFIRM_MS)
    openSocket(false)
  })
}
