import { sessionId, taskLink } from './scope.mjs'

const active = new Set(['starting', 'queued', 'pending', 'running', 'waiting_approval'])
const failed = new Set(['failed', 'error', 'errored'])
const stopped = new Set(['stopped', 'interrupted', 'cancelled', 'canceled'])

export function taskCards(request, knownThread, ingest, registerChild = sessionId) {
  const reads = new Map()

  function read(kind, path, query, permanent) {
    const key = path + '?' + query
    const cached = reads.get(key)
    if (cached && cached.expires > Date.now()) return cached.result
    if (reads.size >= 512) reads.delete(reads.keys().next().value)
    const entry = { expires: Infinity }
    entry.result = request('/api/cross-harness/tasks/' + key).then(response => {
      const value = response?.[kind]
      entry.expires = permanent(value) ? Infinity : Date.now() + 5000
      return value
    }, () => {
      entry.expires = Date.now() + 5000
      return undefined
    })
    reads.set(key, entry)
    return entry.result
  }

  function readTask(row, ref) {
    if (!ref.taskId) return
    const task = encodeURIComponent(ref.taskId)
    const query = new URLSearchParams({ parentId: row.thread, consume: '0', detail: 'compact' })
    if (ref.roundId) query.set('roundId', ref.roundId)
    return read('task', task, query, value => Boolean(ref.roundId && value?.childId && !active.has(value.state)))
  }

  async function resolve(row, part, ref) {
    const task = await readTask(row, ref)
    return { part, state: task?.state ?? ref.state, title: ref.label || task?.name,
      childId: task?.childId || ref.childId, taskId: ref.taskId, roundId: ref.roundId || task?.roundId,
      output: ref.resultSummary ?? task?.resultSummary }
  }

  async function resolvePart(row, part, ref) {
    if (!ref.batchId) return [await resolve(row, part, ref)]
    const query = new URLSearchParams({ parentId: row.thread, detail: 'compact' })
    const batch = await read('batch', 'batches/' + encodeURIComponent(ref.batchId), query, value => Boolean(value?.receipt))
    return Promise.all((batch?.members ?? ref.members ?? []).filter(member => member.taskId)
      .map((member, i) => resolve(row, {
        type: 'tool', id: part.id + ':' + (member.ordinal ?? i + 1), name: 'task', time: { ...part.time },
        state: { status: 'completed', input: {} },
        [taskLink]: { taskId: member.taskId },
      }, member)))
  }

  async function prepareTaskCards(row, messages) {
    const belongs = thread => (thread?.subagent?.parentThreadId || thread?.parentThreadId) === row.thread
    const entries = messages.flatMap(message => (message.content ?? [])
      .filter(part => part[taskLink]).map(part => ({ message, part })))
    if (!entries.length) return
    const linked = await Promise.all(entries.map(async ({ message, part }) =>
      ({ message, part, links: await resolvePart(row, part, part[taskLink]) })))
    const links = linked.flatMap(entry => entry.links.map(link => { link.message = entry.message; return link }))
    const missing = [...new Set(links.flatMap(({ childId }) => childId && !belongs(knownThread(childId)) ? [childId] : []))]
    for (let i = 0; i < missing.length; i += 12) {
      const ids = missing.slice(i, i + 12)
      try {
        const query = new URLSearchParams({ subagents: 'running', include: ids.join(','), limit: '1' })
        const { threads } = await request('/api/threads?' + query)
        ingest(threads.filter(thread => ids.includes(thread.id) && belongs(thread)))
      } catch { /* Leave links pending until the child is visible from this parent. */ }
    }
    // A dispatch card and its completion receipt can both survive as parts
    // for the same child; keep the first and drop later duplicates (distinct
    // taskIds to the same child stay separate).
    const seenChildren = new Set()
    for (const link of links) {
      const { message, part, childId, taskId, roundId, title, state, output } = link
      if (childId) {
        const key = JSON.stringify([childId, taskId, roundId])
        if (seenChildren.has(key)) {
          link.duplicate = true
          const at = message.content.indexOf(part)
          if (at >= 0) message.content.splice(at, 1)
          continue
        }
        seenChildren.add(key)
      }
      const child = childId && knownThread(childId)
      const visible = belongs(child)
      // A task read can miss the terminal state after the child left the
      // running projection; fall back to the visible child's own status so a
      // finished card never stays stuck on running.
      const effectiveState = state || (visible && child?.status && !active.has(child.status) ? child.status : undefined)
      const label = title || child?.title || part.state.input.description
      if (label) {
        const waiting = effectiveState === 'queued' || effectiveState === 'pending'
        part.state.input.description = waiting ? `${label}（排队中）` : label
      }
      const metadata = { ...part.state.metadata }
      delete metadata.sessionID
      // childId is verified (parent-scoped task read or receipt field); a
      // completed child leaves the running projection, so visibility in
      // threadPage must not strip the click target the host needs.
      if (childId) metadata.sessionID = registerChild(childId)
      if (effectiveState) {
        const running = active.has(effectiveState)
        const error = failed.has(effectiveState)
        metadata.status = running ? 'running' : error ? 'error' : stopped.has(effectiveState) ? 'killed' : 'completed'
        part.state.status = running ? 'running' : error ? 'error' : 'completed'
        if (running) delete part.time.completed
        else {
          if (!Number.isFinite(part.time.completed)) {
            const done = Date.parse(child?.updatedAt)
            part.time.completed = Number.isFinite(done) ? done : Date.now()
          }
          if (!error) delete part.state.error
        }
        if (error) part.state.error = { message: output || '子代理执行失败' }
      }
      if (output) part.state.content = [{ type: 'text', text: output }]
      part.state.metadata = metadata
    }
    for (const { message, part, links } of linked) {
      if (!part[taskLink].batchId || !links.length) continue
      for (const link of links) {
        if (!link.part.state.metadata?.sessionID && !link.part.state.input.description) {
          link.part.state.input.description = '子代理'
        }
      }
      message.content.splice(message.content.indexOf(part) + 1, 0,
        ...links.filter(link => !link.duplicate).map(link => link.part))
    }
  }

  prepareTaskCards.activeChildren = async (row, previousIds) => {
    // Include previously active children to get their real terminal status
    // even after they have left the gateway's running projection.
    const include = [row.thread, ...previousIds.slice(0, 12)].join(',')
    const query = new URLSearchParams({ subagents: 'running', include, limit: '1' })
    const { threads } = await request('/api/threads?' + query)
    const children = threads.filter(thread => (thread.subagent?.parentThreadId || thread.parentThreadId) === row.thread)
    ingest(children)
    return children
  }
  return prepareTaskCards
}
