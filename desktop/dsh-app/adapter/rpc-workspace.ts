import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, ok, fail, str, workspacePathKey, writeStorage } from './bridge.ts'
import type { RpcResult } from './bridge.ts'

export async function workspaceRpc(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult> {
  switch (endpoint) {
    case 'workspace/create': {
      const targetPath = String(args.path || '')
      const views = await host.workspace.workspaces()
      const existing = views.find(v => workspacePathKey(v.path) === workspacePathKey(targetPath))
      if (existing) return ok({ workspace: existing, created: false })
      const view = {
        workspaceId: targetPath, path: targetPath,
        title: targetPath.split(/[\\/]/).filter(Boolean).at(-1) || targetPath,
        sessionIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }
      host.workspace.extraWorkspaces.set(targetPath, { workspaceId: targetPath, path: targetPath, title: view.title })
      host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: view })
      host.workspace.pushWorkspaceAccessGrants([view])
      return ok({ workspace: view, created: true })
    }
    case 'workspace/initializeDefault': {
      const views = await host.workspace.workspaces()
      return ok(views[0] ? { workspace: views[0] } : undefined)
    }
    case 'workspace/rename': {
      const renameWorkspaceId = str(args.workspaceId || args.request?.workspaceId || '')
      const renameTitle = str(args.title ?? args.request?.title ?? '').trim()
      if (!renameWorkspaceId) return fail('工作区编号缺失', 'workspace/rename-invalid')
      if (!renameTitle) return fail('标题不能为空', 'workspace/rename-invalid')
      const views = await host.workspace.workspaces()
      const view = views.find(v => v.workspaceId === renameWorkspaceId)
      if (!view) return fail(`workspace not found: ${renameWorkspaceId}`)
      if (views.some(v => v.workspaceId !== renameWorkspaceId && v.title === renameTitle)) return fail('已存在同名项目', 'workspace/rename-invalid')
      host.workspace.workspaceTitles.set(renameWorkspaceId, renameTitle)
      const extra = host.workspace.extraWorkspaces.get(renameWorkspaceId)
      if (extra) extra.title = renameTitle
      host.workspace.persistWorkspaceTitles()
      const updated = { ...view, title: renameTitle, updatedAt: new Date().toISOString() }
      host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: updated })
      return ok({ workspace: updated })
    }
    case 'workspace/delete':
      return fail('gateway adapter: workspace delete is not persisted by the gateway')
    case 'workspace/insertBefore': {
      const views = await host.workspace.workspaces()
      const visibleIds = views.map(v => String(v.workspaceId))
      // Merge into the FULL persisted order instead of overwriting it
      // with the current scope: projects invisible in this harness
      // keep their relative positions for when their scope returns.
      // Visible projects not yet in the persisted order append in
      // current view order; an unknown anchor appends at the end
      // (never jumps a project to the front).
      const merged = [...new Set([...host.workspace.workspaceOrder.map(String), ...visibleIds])]
      const draggedId = String(args.workspaceId)
      const without = merged.filter(id => id !== draggedId)
      const beforeId = args.beforeWorkspaceId ? String(args.beforeWorkspaceId) : ''
      const anchor = beforeId ? without.indexOf(beforeId) : -1
      const at = anchor >= 0 ? anchor : without.length
      without.splice(at, 0, draggedId)
      host.workspace.workspaceOrder = without
      writeStorage('cmc.dsh.workspace-order', JSON.stringify(without))
      host.workspace.pushWorkspaceFrame({ type: 'order', workspaceIds: without })
      return ok({ workspaceIds: without })
    }
    case 'workspace/insertSessionBefore': {
      const views = await host.workspace.workspaces()
      const view = views.find(v => v.workspaceId === String(args.workspaceId))
      if (!view) return fail(`workspace not found: ${String(args.workspaceId)}`)
      const ids = view.sessionIds.filter((id: string) => id !== String(args.sessionId))
      const at = args.beforeSessionId ? Math.max(0, ids.indexOf(String(args.beforeSessionId))) : ids.length
      ids.splice(at, 0, String(args.sessionId))
      const updated = { ...view, sessionIds: ids, updatedAt: new Date().toISOString() }
      host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: updated })
      return ok({ workspace: updated })
    }
    case 'workspace/archiveSession': {
      const archiveId = str(args.sessionId || '') || host.addressId(args)
      if (!archiveId) return fail('会话编号缺失', 'workspace/archive-invalid')
      if (host.native.nativeMode) return fail('原生 DSH 会话不在网关中，无法在此归档', 'workspace/archive-unavailable')
      const state = host.resolve(archiveId)
      if (host.pendingCreates.has(state.localId)) return fail('会话尚未创建，无法归档', 'workspace/archive-unavailable')
      if (!(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      try {
        await host.workspace.archiveGatewayThread(state.realId, args.stopActivity === true)
      } catch (error: any) { return fail(str(error?.message || error), 'workspace/archive-unavailable') }
      host.workspace.archivedSessions.add(state.realId)
      const archivedSessionIds = [...host.workspace.archivedSessions]
      host.workspace.pushWorkspaceFrame({ type: 'archived', archivedSessionIds })
      return ok({ archivedSessionIds })
    }
    case 'workspace/unarchiveSession': {
      const unarchiveId = str(args.sessionId || '') || host.addressId(args)
      if (!unarchiveId) return fail('会话编号缺失', 'workspace/archive-invalid')
      if (host.native.nativeMode) return fail('原生 DSH 会话不在网关中，无法在此取消归档', 'workspace/archive-unavailable')
      const state = host.resolve(unarchiveId)
      // A session archived through this client this episode stays
      // unarchivable even if its row left the visible scope meanwhile;
      // the gateway remains the authority for every other id.
      if (!host.workspace.archivedSessions.has(state.realId) && !(await host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
      try {
        await bridge().api('POST', `/api/threads/${encodeURIComponent(state.realId)}/unarchive`, {})
      } catch (error: any) { return fail(str(error?.message || error), 'workspace/archive-unavailable') }
      host.workspace.archivedSessions.delete(state.realId)
      const archivedSessionIds = [...host.workspace.archivedSessions]
      host.workspace.pushWorkspaceFrame({ type: 'archived', archivedSessionIds })
      return ok({ archivedSessionIds })
    }
    case 'workspace/archiveAllSessions': {
      const archiveAllId = str(args.workspaceId || args.request?.workspaceId || '')
      if (!archiveAllId) return fail('工作区编号缺失', 'workspace/archive-invalid')
      if (host.native.nativeMode) return fail('原生 DSH 会话不在网关中，无法在此归档', 'workspace/archive-unavailable')
      const views = await host.workspace.workspaces()
      const view = views.find(v => v.workspaceId === archiveAllId)
      if (!view) return fail(`workspace not found: ${archiveAllId}`)
      // Pre-validate before any write (upstream refuses the whole
      // operation while a member is active): every member must be
      // in scope and idle. Pending creates have no gateway thread
      // and are skipped rather than archived.
      const targets: string[] = []
      const activeIds: string[] = []
      for (const memberId of view.sessionIds) {
        const memberState = host.resolve(String(memberId))
        if (host.pendingCreates.has(memberState.localId)) continue
        if (host.workspace.archivedSessions.has(memberState.realId)) continue
        if (!(await host.assertSessionInScope(memberState))) return fail('session out of scope', 'session/out-of-scope')
        const memberRow = host.threads.get(memberState.realId)
        if (memberRow?.status === 'running' || memberState.running) activeIds.push(memberState.realId)
        else targets.push(memberState.realId)
      }
      if (activeIds.length) {
        return { ok: false, error: { code: 'workspace/sessions-active', message: '工作区仍有会话正在运行', details: { sessions: activeIds } } } as RpcResult
      }
      const newlyArchivedSessionIds: string[] = []
      for (const targetId of targets) {
        try {
          await host.workspace.archiveGatewayThread(targetId, false)
        } catch (error: any) {
          if (newlyArchivedSessionIds.length) host.workspace.pushWorkspaceFrame({ type: 'archived', archivedSessionIds: [...host.workspace.archivedSessions] })
          return fail(str(error?.message || error), 'workspace/archive-unavailable')
        }
        host.workspace.archivedSessions.add(targetId)
        newlyArchivedSessionIds.push(targetId)
      }
      const archivedSessionIds = [...host.workspace.archivedSessions]
      host.workspace.pushWorkspaceFrame({ type: 'archived', archivedSessionIds })
      return ok({ newlyArchivedSessionIds, archivedSessionIds })
    }
    case 'workspace/pinSession':
    case 'workspace/unpinSession': {
      const pinned = endpoint === 'workspace/pinSession'
      const pinSessionId = String(args.sessionId || '')
      if (!pinSessionId) return fail('gateway adapter: pin sessionId missing')
      await host.workspace.ensureGatewayCapabilities()
      if (!host.workspace.pinAllowedFor(pinSessionId)) return fail('gateway adapter: pin unsupported for this harness')
      await bridge().api('POST', `/api/threads/${encodeURIComponent(pinSessionId)}/pin`, { pinned })
      const pinRow = host.threads.get(pinSessionId)
      if (pinRow) {
        if (pinned) {
          const position = Math.max(0, ...[...host.threads.values()].map((t: any) => Number(t?.pinnedIndex) || 0)) + 1
          pinRow.pinnedIndex = position
        } else {
          delete pinRow.pinnedIndex
        }
      }
      host.workspace.pinnedEnsuredAt = 0
      host.workspace.syncPinnedSessions()
      return ok({ pinnedSessionIds: host.workspace.pinnedSessions })
    }
    default: return fail(`gateway adapter: unsupported endpoint ${endpoint}`)
  }
}
