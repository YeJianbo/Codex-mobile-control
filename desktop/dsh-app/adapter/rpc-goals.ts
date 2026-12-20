import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, ok, fail, str } from './bridge.ts'
import type { RpcResult } from './bridge.ts'

export async function goalsRpc(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult> {
  switch (endpoint) {
    case 'goals/get': {
      const state = host.resolve(host.addressId(args))
      if (!state.goalProj || host.goals.isCodexGoal(state)) await host.goals.refreshGoal(state)
      return ok(host.goals.goalViewOf(state))
    }
    case 'goals/create': {
      const state = host.resolve(host.addressId(args))
      const objective = str(args.request?.objective || '')
      if (!objective) return fail('目标内容不能为空', 'goal/invalid')
      try {
        const goal = await host.goals.patchGoal(state, { objective, status: 'active' })
        if (goal) host.goals.setGoalFromRaw(state, goal); else await host.goals.refreshGoal(state)
      } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      host.frames.pushControlProjection(state)
      return ok({ ref: { id: state.goalProj?.goal?.id || '', revision: state.goalProj?.goal?.revision || 0 } })
    }
    case 'goals/edit': {
      const state = host.resolve(host.addressId(args))
      const cas = host.goals.goalCas(state, args.ref)
      if (cas) return cas
      const objective = args.request?.objective
      if (typeof objective !== 'string' || !objective.trim()) return fail('目标内容不能为空', 'goal/invalid')
      try {
        const expectedObjective = state.goalProj?.goal?.objective
        if (expectedObjective === objective.trim()) return ok(host.goals.goalViewOf(state))
        const goal = await host.goals.patchGoal(state, { objective: objective.trim(), expectedObjective })
        if (goal) host.goals.setGoalFromRaw(state, goal); else await host.goals.refreshGoal(state)
      } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      host.frames.pushControlProjection(state)
      return ok(host.goals.goalViewOf(state))
    }
    case 'goals/pause': {
      const state = host.resolve(host.addressId(args))
      const cas = host.goals.goalCas(state, args.ref)
      if (cas) return cas
      try {
        const goal = await host.goals.patchGoal(state, { status: 'paused' })
        if (goal) host.goals.setGoalFromRaw(state, goal); else await host.goals.refreshGoal(state)
      } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      host.frames.pushControlProjection(state)
      return ok(host.goals.goalViewOf(state))
    }
    case 'goals/resume': {
      const state = host.resolve(host.addressId(args))
      const cas = host.goals.goalCas(state, args.ref)
      if (cas) return cas
      // Web parity (console changeGoalStatus): resume is POST
      // goal/continue only — the gateway activates the goal as it starts
      // the continuation turn — carrying the session's current
      // same-harness model/effort/permission/project. A failed continue
      // propagates to the goal bar instead of reporting a false resume.
      const threadHarness = host.threads.get(state.realId)?.harness ? String(host.threads.get(state.realId).harness) : undefined
      const selection = state.selectedModel && (!threadHarness || state.selectedModel.provider === threadHarness) ? state.selectedModel : undefined
      const threadModel = str(host.threads.get(state.realId)?.model || '')
      const modelField = selection?.model || threadModel || undefined
      const effortField = selection?.reasoningEffort || (modelField && state.lastUsedModel?.model === modelField ? state.lastUsedModel.reasoningEffort : undefined)
      const permission = (window as any).localStorage?.getItem('cmc.dsh.permission') || 'auto'
      let goal: any
      try {
        const data = await bridge().api('POST', `/api/threads/${encodeURIComponent(state.realId)}/goal/continue`, {
          requestId: crypto.randomUUID(),
          ...(modelField ? { model: modelField } : {}),
          ...(effortField ? { effort: effortField } : {}),
          permission,
          ...(state.cwd ? { projectPath: state.cwd } : {}),
        })
        state.goalRead++
        goal = data?.goal
      } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      if (goal) host.goals.setGoalFromRaw(state, goal)
      else await host.goals.refreshGoal(state)
      host.frames.pushControlProjection(state)
      return ok(host.goals.goalViewOf(state))
    }
    case 'goals/complete': {
      const state = host.resolve(host.addressId(args))
      const cas = host.goals.goalCas(state, args.ref)
      if (cas) return cas
      try {
        const goal = await host.goals.patchGoal(state, { status: 'complete' })
        if (goal) host.goals.setGoalFromRaw(state, goal); else await host.goals.refreshGoal(state)
      } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      host.frames.pushControlProjection(state)
      return ok(host.goals.goalViewOf(state))
    }
    case 'goals/clear': {
      const state = host.resolve(host.addressId(args))
      const cas = host.goals.goalCas(state, args.ref)
      if (cas) return cas
      const ref = { id: state.goalProj.goal.id, revision: state.goalProj.goal.revision }
      try { await host.goals.patchGoal(state, { status: 'complete' }) } catch (error: any) { return fail(str(error?.message || error), 'goal/unavailable') }
      state.goalProj = null
      state.goalRaw = null
      state.goalSeenKey = ''
      host.goals.emitGoalActivation(state)
      host.frames.pushControlProjection(state)
      return ok(ref)
    }
    default: return fail(`gateway adapter: unsupported endpoint ${endpoint}`)
  }
}
