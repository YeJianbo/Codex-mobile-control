import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, ok, fail, str, workspacePathKey, requestId, bytesToBase64, base64ToBytes, normalizeImageMediaType } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { gwReceipts, uploadViaBridge } from './attachments.ts'
import { LOCAL_AGENT_HARNESSES } from './actions.ts'

export async function sessionsRpc(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult> {
  switch (endpoint) {
    case 'session/updateQueue': return host.prompts.updatePromptQueue(args)
    case 'session/list': {
      const rows = await host.sidebar.ensureThreads()
      // Bounded global prefix plus any per-project pages fetched on
      // expand (merged into the same cache): older sessions beyond
      // both arrive via search/direct open or the next project page,
      // never by growing the shared global limit on a list read.
      return ok({ items: rows.filter(t => host.scopeVisible(t)).map(t => host.sidebar.summaryOf(t)) })
    }
    case 'session/page': {
      const state = host.resolve(host.addressId(args))
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      await host.history.ensureHistory(state)
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      const budget = host.history.resolveHistoryBudget(args)
      const beforeSeq = typeof args.beforeSeq === 'number' ? args.beforeSeq : undefined
      const throughSeq = typeof args.throughSeq === 'number' ? args.throughSeq : undefined
      if (beforeSeq !== undefined) {
        let guard = 0
        while (state.histHasMore && state.events.length && state.events[0].seq >= beforeSeq && guard++ < 8) {
          if (!(await host.history.fetchOlder(state))) break
        }
        const tail = host.history.historyRecords(state, beforeSeq, budget)
        if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
        return ok({ records: tail.records, hasMore: tail.hasMore, cursor: throughSeq ?? (state.events.length ? state.seq : -1) })
      }
      if (throughSeq !== undefined) {
        let guard = 0
        while (state.histHasMore && state.events.length && state.events[0].seq > throughSeq && guard++ < 8) {
          if (!(await host.history.fetchOlder(state))) break
        }
      }
      const tail = host.history.historyRecords(state, throughSeq === undefined ? Infinity : throughSeq + 1, budget)
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      return ok({ records: tail.records, hasMore: tail.hasMore, cursor: throughSeq ?? (state.events.length ? state.seq : -1) })
    }
    case 'session/create': {
      const id = `gw-${crypto.randomUUID()}`
      let cwd = args.cwd ? String(args.cwd) : undefined
      const views = await host.workspace.workspaces().catch(() => [] as any[])
      if (!cwd && args.workspaceId) cwd = views.find(v => v.workspaceId === String(args.workspaceId))?.path
      let view = args.workspaceId ? views.find(v => v.workspaceId === String(args.workspaceId)) : undefined
      if (!view && cwd) view = views.find(v => workspacePathKey(v.path) === workspacePathKey(cwd))
      host.pendingCreates.set(id, { cwd, harness: host.currentHarness })
      host.stateFor(id)
      host.workspace.pushAccessGrant(id)
      if (view) {
        let members = host.pendingMembers.get(view.workspaceId)
        if (!members) { members = new Set(); host.pendingMembers.set(view.workspaceId, members) }
        members.add(id)
        host.pendingWorkspaceOf.set(id, view.workspaceId)
        if (host.currentHarness) {
          host.harnessMemory.set(host.currentHarness, { ...(host.harnessMemory.get(host.currentHarness) || {}), workspaceId: view.workspaceId })
          host.persistHarnessMemory()
        }
        const updated = { ...view, sessionIds: [...new Set([...view.sessionIds, id])], updatedAt: new Date().toISOString() }
        host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: updated })
      }
      return ok({ sessionId: id })
    }
    case 'models/catalog': {
      // rc.1 global catalog read. Native DeepSeek scope serves the
      // Host's own catalog (real provider groups/efforts); joining an
      // entry already in flight is fine, but the menu must not spawn
      // a Host the user has not entered, so an unentered scope fails
      // readable and the seat's retry reloads after entry.
      if (host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable()) {
        const ready = await host.native.nativeReadyWithoutEnter()
        if (!ready.ok) return fail(ready.message as string, ready.code as string)
        const catalog = await host.native.nativeCallOrFail('models', {})
        if (catalog.ok === false) return fail(catalog.message, catalog.code)
        return ok(catalog.value)
      }
      return ok(await host.models.currentHarnessModelCatalog())
    }
    case 'session/modelCatalog': {
      return ok(await host.models.currentHarnessModelCatalog())
    }
    case 'session/selectModel': {
      const pendingState = host.resolve(host.addressId(args))
      const pendingCreate = host.pendingCreates.get(pendingState.localId)
      if (pendingCreate && (pendingCreate.harness === 'codex' || (pendingCreate.harness && LOCAL_AGENT_HARNESSES.has(pendingCreate.harness)))) {
        const provider = String(args.provider || '')
        const model = String(args.model || '')
        const pendingHarness = pendingCreate.harness || host.currentHarness
        if (!provider || !model || (pendingHarness && provider !== pendingHarness)) {
          return fail(`model unavailable: ${provider}/${model}`, 'session/model-unavailable')
        }
        const selection = { provider, model, ...(args.reasoningEffort ? { reasoningEffort: String(args.reasoningEffort) } : {}) }
        pendingState.selectedModel = selection
        pendingState.selectedModelPinAt = Date.now()
        host.workspace.pushAccessGrant(pendingState.localId)
        host.frames.pushControlProjection(pendingState)
        return ok({ selected: selection })
      }
      const catalog = await host.models.modelCatalogData()
      const provider = String(args.provider || '')
      const model = String(args.model || '')
      if (!catalog.byKey.has(`${provider}\u0000${model}`)) {
        return fail(`model unavailable: ${provider}/${model}`, 'session/model-unavailable')
      }
      const state = host.resolve(host.addressId(args))
      const threadHarness = host.threads.get(state.realId)?.harness ? String(host.threads.get(state.realId).harness) : undefined
      const sessionHarness = host.pendingCreates.has(state.localId) ? host.currentHarness : threadHarness || host.currentHarness
      if (sessionHarness && provider !== sessionHarness) {
        return fail(`此会话属于 ${sessionHarness}，请选择该 Harness 的模型`, 'session/model-unavailable')
      }
      const selection = { provider, model, ...(args.reasoningEffort ? { reasoningEffort: String(args.reasoningEffort) } : {}) }
      state.selectedModel = selection
      state.selectedModelPinAt = Date.now()
      host.workspace.pushAccessGrant(state.localId)
      host.frames.pushControlProjection(state)
      return ok({ selected: selection })
    }
    case 'session/prompt': {
      const state = host.resolve(host.addressId(args))
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      const parts = Array.isArray(args.content) ? args.content : []
      const textParts = parts.filter((p: any) => p?.type === 'text')
      const text = textParts.map((p: any) => str(p.text)).join('\n')
      // Register the echo before any further await (attachment upload,
      // model lookup, socket connect): the gateway can publish this
      // message's user.message before the submit call resolves, and
      // convert() links it to the client's optimistic bubble by this
      // requestId. Every failure exit below drops the echo again.
      const reqId = str(args.requestId || requestId())
      state.pendingEchoes.push({ requestId: reqId, text, at: Date.now() })
      const dropEcho = () => { state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== reqId) }
      const images: { id: string; name: string }[] = []
      const files: { id: string; name: string; mime: string; size: number }[] = []
      for (const part of parts) {
        if (part?.type === 'file' && typeof part.receiptId === 'string') {
          const receipt = gwReceipts.get(part.receiptId)
          if (!receipt) { dropEcho(); return fail('附件已失效，请重新添加', 'attachment/missing-receipt') }
          if (receipt.kind === 'image') images.push({ id: receipt.id, name: receipt.name })
          else files.push({ id: receipt.id, name: receipt.name, mime: receipt.mime, size: receipt.size })
        } else if (part?.type === 'image' && typeof part.data === 'string') {
          const mime = normalizeImageMediaType(str(part.mediaType) || 'image/png')
          const value = await uploadViaBridge({ kind: 'image', name: str(part.name) || '图片', mime, data: base64ToBytes(part.data) })
          images.push({ id: value.image.attachmentId, name: value.image.name || str(part.name) || '图片' })
        } else if ((part?.type === 'image' || part?.type === 'file') && part.attachment?.attachmentId) {
          const aid = str(part.attachment.attachmentId)
          if (/\.(png|jpe?g|gif|webp)$/i.test(aid)) images.push({ id: aid, name: str(part.attachment.name) || '图片' })
          else files.push({ id: aid, name: str(part.attachment.name) || '附件', mime: 'application/octet-stream', size: Number(part.attachment.bytes) || 0 })
        }
      }
      const permission = (window as any).localStorage?.getItem('cmc.dsh.permission') || 'auto'
      const pending = host.pendingCreates.has(state.localId)
      // Model resolution: an explicit session selection wins; an existing
      // session with no selection omits model entirely so its original
      // harness/model continues (never borrow another harness's default).
      // Only thread.start (new session) needs a concrete model.
      let modelField: string | undefined
      let effortField: string | undefined
      const threadHarness = host.threads.get(state.realId)?.harness ? String(host.threads.get(state.realId).harness) : undefined
      const sessionHarness = pending ? host.currentHarness : threadHarness
      const selection = state.selectedModel && (!sessionHarness || state.selectedModel.provider === sessionHarness)
        ? state.selectedModel : undefined
      if (selection) {
        modelField = selection.model
        effortField = selection.reasoningEffort
      } else if (pending) {
        const hint = await host.models.threadStartModel(state)
        modelField = hint.model || undefined
        effortField = hint.effort
        if (!modelField) { dropEcho(); return fail('no available model for new session') }
      }
      if (modelField) state.lastUsedModel = { provider: selection?.provider || sessionHarness || 'gateway', model: modelField, ...(effortField ? { reasoningEffort: effortField } : {}) }
      // Primary submissions always enter the gateway followup queue,
      // whatever mode the client sent and whatever the adapter's
      // running projection says (both can lag): the gateway checks
      // the thread's real status itself — running parks the entry
      // for the next turn, idle admits it as a new turn — and the
      // POST is idempotent on reqId, so a retry never duplicates.
      // Steering into a running turn happens only through the
      // explicit queue-item action in session/updateQueue. The
      // refresh afterwards republishes the inbox from the gateway
      // list, so a parked entry shows in the next-turn queue instead
      // of vanishing until delivery.
      if (!pending) {
        try {
          await bridge().api('POST', host.prompts.gatewayQueuePath(state), {
            id: reqId, text,
            ...(modelField ? { model: modelField } : {}),
            ...(effortField ? { effort: effortField } : {}),
            permission, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
          })
        } catch (error: any) {
          dropEcho()
          return fail(`排队发送失败：${str(error?.message || error)}`, 'session/queue-failed')
        }
        await host.prompts.refreshGatewayPromptQueue(state)
        host.sidebar.noteDerivedTitle(state, text)
        return ok({ accepted: true })
      }
      const ws = await host.ensureSocket()
      const cwd = host.pendingCreates.get(state.localId)?.cwd || await host.models.firstProjectPath()
      if (!(await host.assertSessionInScope(state))) { dropEcho(); return fail('session out of scope', 'session/out-of-scope') }
      host.pendingByRequest.set(reqId, state.localId)
      host.pendingByRequestAt.set(reqId, Date.now())
      ws.send(JSON.stringify({ type: 'thread.start', requestId: reqId, projectPath: cwd, model: modelField, ...(effortField ? { effort: effortField } : {}), permission, initialText: text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) }))
      // The pending session gets its derived title immediately; the
      // binding to the real thread id carries state.derivedTitle over.
      if (host.sidebar.noteDerivedTitle(state, text)) host.frames.pushControlProjection(state)
      return ok({ accepted: true })
    }
    case 'session/cancel': {
      const state = host.resolve(str(args.sessionId))
      const ws = await host.ensureSocket()
      ws.send(JSON.stringify({ type: 'turn.interrupt', threadId: state.realId, requestId: requestId() }))
      return ok({ accepted: true })
    }
    case 'session/search': {
      // The upstream client aborts superseded searches via this call's
      // signal, and a harness switch rebuilds the sidebar scope: either
      // event makes this search stale. Stale searches stop before the
      // queued prefix expansion and discard late responses instead of
      // inserting rows from the scope they started in. An aborted (not
      // just superseded) call answers gateway/cancelled, matching the
      // call() wrapper; an epoch-only stale search answers empty.
      const searchEpoch = host.harnessEpoch
      const searchHarness = host.currentHarness
      const isSearchStale = () => signal?.aborted === true || host.harnessEpoch !== searchEpoch || host.currentHarness !== searchHarness
      const staleResult = (): RpcResult<any> => signal?.aborted ? fail('gateway adapter: aborted', 'gateway/cancelled') : ok({ items: [], hasMore: false })
      const rows = await host.sidebar.ensureThreads()
      if (isSearchStale()) return staleResult()
      const rawQuery = str(args.query)
      const query = rawQuery.toLowerCase()
      const matchRows = (list: any[]) => list.filter(t => `${t.title || ''} ${t.projectPath || ''}`.toLowerCase().includes(query) && (host.scopeVisible(t)))
      const items: { sessionId: string; snippet: string }[] = []
      const seenIds = new Set<string>()
      const pushItem = (sessionId: string, snippet: string) => {
        if (!sessionId || seenIds.has(sessionId) || isSearchStale()) return
        seenIds.add(sessionId)
        items.push({ sessionId, snippet: snippet.slice(0, 240) })
      }
      for (const t of matchRows(rows)) pushItem(String(t.id), str(t.title || t.projectPath || t.id))
      let serverCapped = false
      if (query.trim() && items.length < 20 && !isSearchStale()) {
        // True server search first: covers message bodies and cloud
        // titles across the whole archive in one bounded request.
        try {
          const agent = host.currentHarness ? `&agent=${encodeURIComponent(host.currentHarness)}` : ''
          const data = await bridge().api('GET', `/api/threads/search?q=${encodeURIComponent(rawQuery.trim().slice(0, 120))}&limit=20${agent}`)
          if (isSearchStale()) return staleResult()
          const matches = Array.isArray(data?.matches) ? data.matches : []
          serverCapped = matches.length >= 20
          for (const m of matches) pushItem(str(m.threadId), str(m.snippet || m.title || m.threadId))
        } catch { if (isSearchStale()) return staleResult() /* else fall through to the bounded prefix scan below */ }
      }
      if (query.trim() && items.length < 20 && !isSearchStale()) {
        // Server search does not title-scan local threads, so a
        // title-only old session can still be missing: bounded,
        // explicit prefix scan (matched rows only merge/announce).
        for (const t of await host.sidebar.expandSearchMatches(query, isSearchStale)) pushItem(String(t.id), str(t.title || t.projectPath || t.id))
        if (isSearchStale()) return staleResult()
      }
      // Beyond-page results need a client summary: announce cached but
      // unannounced rows, and pull rows the server search named but the
      // cache has never held (single include per result, results <= 20).
      for (const item of items.slice(0, 20)) {
        if (isSearchStale()) return staleResult()
        if (!host.threads.has(item.sessionId)) await host.sidebar.ensureThreadRow(item.sessionId, true)
        if (isSearchStale()) return staleResult()
        const row = host.threads.get(item.sessionId)
        if (row && !host.sidebar.announcedSessions.has(item.sessionId) && host.scopeVisible(row)) host.frames.emitAdded(row)
      }
      return ok({ items: items.slice(0, 20), hasMore: items.length > 20 || serverCapped })
    }
    case 'session/projections': {
      const state = host.resolve(str(args.sessionId))
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      await host.history.ensureHistory(state)
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      await Promise.all([host.prompts.refreshGatewayPromptQueue(state, false), host.goals.syncCodexGoal(state)])
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      return ok({ kind: 'sequenced', ...host.goals.projectionsOf(state) })
    }
    case 'session/attachment': {
      const attachment = args.attachment && typeof args.attachment === 'object' ? args.attachment : {}
      const id = str(attachment.attachmentId || '')
      if (!id) return fail('附件编号缺失', 'attachment/invalid')
      const kind = /\.(png|jpe?g|gif|webp)$/i.test(id) ? 'image' : 'file'
      try {
        const result = await bridge().attachment?.(kind, id)
        if (!result) return fail('附件读取不可用', 'attachment/unavailable')
        const bytes = result.data instanceof Uint8Array ? result.data : new Uint8Array(result.data || [])
        return ok({ attachment, data: bytesToBase64(bytes) })
      } catch (error: any) { return fail(str(error?.message || error), 'attachment/unavailable') }
    }
    case 'fileUploads/upload': {
      const req = args.request && typeof args.request === 'object' ? args.request : {}
      try {
        return ok(await uploadViaBridge({ kind: 'file', name: str(req.name) || '附件', mime: 'application/octet-stream', data: base64ToBytes(str(req.data || '')) }))
      } catch (error: any) { return fail(str(error?.message || error), 'upload/failed') }
    }
    case 'session/rename': {
      const renameId = str(args.sessionId || '') || host.addressId(args)
      if (!renameId) return fail('会话编号缺失', 'session/rename-invalid')
      const title = str(args.title ?? args.request?.title ?? '').trim()
      if (!title) return fail('标题不能为空', 'session/rename-invalid')
      if (title.length > 160) return fail('标题过长（最多 160 字）', 'session/rename-invalid')
      if (host.native.nativeMode) return fail('原生 DSH 会话不在网关中，无法在此重命名', 'session/rename-unavailable')
      const state = host.resolve(renameId)
      if (host.pendingCreates.has(state.localId)) return fail('会话尚未创建，无法重命名', 'session/rename-unavailable')
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      let data: any
      try {
        data = await bridge().api('PATCH', `/api/threads/${encodeURIComponent(state.realId)}`, { title })
      } catch (error: any) { return fail(str(error?.message || error), 'session/rename-unavailable') }
      // Reflect locally only after the gateway accepted the rename:
      // the merged row re-announces the new title to the sidebar and
      // the control projection carries it into the opened session.
      const accepted = str(data?.thread?.title || title)
      const row = host.threads.get(state.realId)
      if (row) {
        if (row.title !== accepted) host.sidebar.setThreadRow({ ...row, title: accepted })
        else host.sidebar.rememberUpstreamTitle(state.realId, accepted)
        host.sidebar.syncStateTitle(state)
      }
      host.frames.pushControlProjection(state)
      return ok({ title: accepted, seq: state.projSeq ?? Math.max(0, state.seq) })
    }
    case 'session/fork': {
      const forkId = str(args.sessionId || '') || host.addressId(args)
      if (!forkId) return fail('会话编号缺失', 'session/fork-unavailable')
      if (host.native.nativeMode) return fail('原生 DSH 会话不支持网关分叉', 'session/fork-unavailable')
      // The gateway fork branches the whole thread; an exact-prefix
      // fork (chat fork-from-here) must fail instead of silently
      // forking everything.
      if (args.atSeq !== undefined && args.atSeq !== null) return fail('网关分叉仅支持从最新位置分叉', 'session/fork-unavailable')
      if (args.origin !== undefined && args.origin !== null) return fail('此分叉类型不受支持', 'session/fork-unavailable')
      const state = host.resolve(forkId)
      if (host.pendingCreates.has(state.localId)) return fail('会话尚未创建，无法分叉', 'session/fork-unavailable')
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      let data: any
      try {
        data = await bridge().api('POST', `/api/threads/${encodeURIComponent(state.realId)}/fork`, {})
      } catch (error: any) {
        const message = str(error?.message || error)
        const code = /暂不支持|不支持|unavailable/i.test(message) ? 'session/fork-unavailable' : 'session/fork-failed'
        return fail(message, code)
      }
      const childId = str(data?.thread?.id || data?.sessionId || data?.id || '')
      if (!childId) return fail('网关未返回分叉会话编号', 'session/fork-unavailable')
      // Merge the child before returning so the client's follow-up
      // rename of the fork (increased title) finds its row and the
      // sidebar announces it under the source workspace.
      const sourceRow = host.threads.get(state.realId)
      const childRow = { ...(data?.thread && typeof data.thread === 'object' ? data.thread : {}), id: childId, harness: str(data?.thread?.harness || sourceRow?.harness || host.currentHarness || '') || undefined }
      host.sidebar.setThreadRow(childRow)
      const stored = host.threads.get(childId)
      if (stored && host.scopeVisible(stored)) host.frames.emitAdded(stored)
      host.workspace.pushAccessGrant(childId)
      const forkViews = await host.workspace.workspaces().catch(() => [] as any[])
      if (forkViews.length) host.workspace.pushWorkspaceFrame({ type: 'replace', value: { items: forkViews, archivedSessionIds: [...host.workspace.archivedSessions], pinnedSessionIds: host.workspace.gatewayPinnedSessions() } })
      return ok({ sessionId: childId })
    }
    case 'sessionStatus/mark': {
      // remote.mark(sessionId, action) arrives as named params or a
      // positional pair; accept both shapes.
      const markId = str(Array.isArray(args) ? args[0] : (args?.sessionId || args?.request?.sessionId || '')) || host.addressId(args)
      if (!markId) return fail('会话编号缺失', 'sessionStatus/mark-invalid')
      let action: any = Array.isArray(args) ? args[1] : (args?.action || args?.request?.action)
      if (typeof action === 'string') action = { type: action }
      if (host.native.nativeMode) return fail('原生 DSH 会话不在网关中，无法在此标记已读', 'sessionStatus/mark-unavailable')
      const state = host.resolve(markId)
      if (host.pendingCreates.has(state.localId)) return fail('会话尚未创建', 'sessionStatus/mark-unavailable')
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      const row = host.threads.get(state.realId)
      try {
        if (action?.type === 'unread') {
          const data = await bridge().api('POST', `/api/threads/${encodeURIComponent(state.realId)}/unread`, {})
          const completedAt = Number(data?.completedAt) || Number(row?.readingCompletedAt ?? row?.completedAt) || 0
          if (row) { row.unread = true; row.readingCompletedAt = completedAt }
          host.workspace.pushReadingState({ sessionId: state.realId, completedTurn: completedAt, failed: row?.status === 'failed' || row?.status === 'error', readTurn: 0, manualUnread: true })
        } else if (action?.type === 'read' || action?.type === 'acknowledge') {
          const through = Number(action?.throughTurn)
          const completedAt = Math.max(Number.isSafeInteger(through) && through > 0 ? through : 0, Number(row?.readingCompletedAt ?? row?.completedAt) || 0) || Date.now()
          await bridge().api('POST', `/api/threads/${encodeURIComponent(state.realId)}/read`, { completedAt })
          if (row) { row.unread = false; row.readingCompletedAt = completedAt }
          host.workspace.pushReadingState({ sessionId: state.realId, completedTurn: completedAt, failed: false, readTurn: completedAt, manualUnread: false })
        } else {
          return fail('无效的已读标记', 'sessionStatus/mark-invalid')
        }
        host.workspace.refreshLocalReading()
      } catch (error: any) { return fail(str(error?.message || error), 'sessionStatus/mark-unavailable') }
      return ok(undefined)
    }
    default: return fail(`gateway adapter: unsupported endpoint ${endpoint}`)
  }
}
