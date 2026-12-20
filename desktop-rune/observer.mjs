import { randomUUID } from 'node:crypto'

// One notification connection per window. The submission socket owns local
// turns. This stream only updates imported sessions already opened here.
export function observeSessions(api, live, invalidate) {
  const streams = new Set(), opened = new Map()
  let socket, reconnect, cursor, focus, refreshTimer, retry = 0
  function select(row, settings) {
    opened.delete(row.thread)
    opened.set(row.thread, row)
    if (opened.size > 128) opened.delete(opened.keys().next().value)
    if (focus !== row.thread) {
      focus = row.thread
      if (socket?.readyState === 1)
        socket.send(JSON.stringify({ type: 'thread.focus', requestId: randomUUID(), threadId: focus }))
    }
    live.select(row, settings)
  }
  function emit(row, type, data = {}) {
    const event = { id: 'evt_' + randomUUID().replaceAll('-', ''), type: 'session.' + type,
      created: Date.now(), location: row.info.location, data: { sessionID: row.info.id, ...data } }
    for (const stream of streams) stream.sendEvent(event)
  }
  const reads = new Map()
  async function refresh(row) {
    const { thread } = row
    const token = {}
    reads.set(thread, token)
    try {
      const { settings, status } = await api.history(thread, 1)
      if (reads.get(thread) !== token || opened.get(thread) !== row || focus !== thread || live.running.has(row.info.id)) return
      live.select(row, settings)
      if (status && row.status !== status) update(row, status)
    } catch {
      // Leave the previous state intact until the next event or history read.
    } finally {
      if (reads.get(thread) === token) reads.delete(thread)
    }
  }
  function scheduleRefresh() {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      const row = opened.get(focus)
      if (row && !live.running.has(row.info.id)) void refresh(row)
    }, 350)
  }
  function update(row, status) {
    const busy = value => value === 'running' || value === 'waiting_approval'
    const wasBusy = busy(row.status)
    row.status = status
    if (busy(status) && !wasBusy) emit(row, 'execution.started')
    if (!busy(status) && wasBusy) {
      const outcome = status === 'interrupted' ? 'interrupted' : ['error', 'failed'].includes(status) ? 'failed' : 'succeeded'
      emit(row, 'execution.' + outcome)
    }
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
      if (streams.size) reconnect = setTimeout(start, Math.min(30000, 1000 * 2 ** Math.min(5, retry++)))
    })
    conn.on('message', raw => {
      if (socket !== conn) return
      let event
      try { event = JSON.parse(String(raw)) } catch { return }
      if (event.type === 'connected') {
        retry = 0
        if (event.replayGap) { cursor = undefined; query.delete('lastEventId'); invalidate() }
        if (focus && opened.has(focus)) scheduleRefresh()
        return
      }
      const replay = event.replayed && !query.has('lastEventId')
      if (event.eventId) cursor = event.eventId
      if (replay || !event.threadId) return
      const row = opened.get(event.threadId)
      if (['thread.started', 'thread.title.updated', 'turn.started', 'turn.completed'].includes(event.type))
        invalidate()
      if (!row || live.running.has(row.info.id)) return
      if (event.type === 'thread.title.updated') {
        row.info.title = event.title
        emit(row, 'renamed', { title: event.title })
      } else if (event.type === 'turn.started') {
        reads.delete(row.thread)
        row.remoteTurnId = event.turnId
        update(row, 'running')
      } else if (event.type === 'turn.completed') {
        if (row.remoteTurnId && event.turnId && row.remoteTurnId !== event.turnId) return
        delete row.remoteTurnId
        update(row, event.status)
        if (row.thread === focus) scheduleRefresh()
      } else if (row.thread === focus && ['model.changed', 'thread.settings.updated', 'thread.history.changed'].includes(event.type)) {
        scheduleRefresh()
      }
    })
  }
  function attach(stream) {
    streams.add(stream)
    live.attach(stream)
    start()
    stream.once('close', () => {
      streams.delete(stream)
      if (!streams.size) stop()
    })
  }
  function stop() {
    clearTimeout(reconnect)
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    reads.clear()
    const conn = socket
    socket = undefined
    conn?.close()
  }
  return { ...live, attach, select, close() { stop(); opened.clear(); streams.clear(); live.close() } }
}
