import type { GatewayTransport } from '../gateway-adapter.ts'
import { fail, str } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { LOCAL_AGENT_HARNESSES, NATIVE_CALL_ENDPOINTS } from './actions.ts'

export interface EndpointBackend {
  call(endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult | undefined>
}

// Only an unclaimed endpoint may continue to the gateway.
export async function dispatchDirect(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult | undefined> {
  // Native deepseek scope: delegate to the Host passthrough. A failed
  // enter fails the call with the Host's readable message — never a
  // silent gateway fallback, and a prompt is never resent from here.
  if (host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable() && NATIVE_CALL_ENDPOINTS.has(endpoint)) {
    const entered = await host.native.ensureNativeMode()
    if (!entered.ok) return fail(entered.message, entered.code)
    return host.native.call(endpoint, args, signal)
  }
  // Local Codex scope: create/prompt/cancel go to the sidecar exactly
  // once; a failure surfaces readably and is never resent via the
  // gateway. List/page/catalog/selectModel/search/attachment/
  // projections keep their gateway cases below, which read through the
  // local intercepts (fetchThreadRowsPage / fetchHistoryWindow /
  // modelCatalogData / workspaces).
  if (host.currentHarness === 'codex' && host.codex.localCodexBridgeAvailable()) {
    const enteredLocal = await host.codex.ensureLocalCodexMode()
    if (enteredLocal.ok && (endpoint === 'session/create' || endpoint === 'session/prompt' || endpoint === 'session/cancel')) {
      return host.codex.call(endpoint, args)
    }
  }
  // Local AgentHost scopes: same exactly-once rule, with the channel
  // chosen BEFORE any write. create goes to the entered harness's
  // sidecar. prompt/cancel go to the sidecar only when the target is
  // an owned ordinary row (or a pending create of this harness);
  // subagent/delegation rows, desktop mirrors and other-harness rows
  // take the gateway cases below directly — never sidecar-first-then-
  // retry. A sidecar failure after entry surfaces readably and is
  // NEVER resent via the gateway. Entering happens before any send
  // attempt, so an enter failure (never entered) keeps the gateway
  // serving the scope; list/page/catalog/search/attachment/
  // projections keep their gateway cases below, reading through the
  // local intercepts (fetchThreadRowsPage / fetchHistoryWindow /
  // modelCatalogData / workspaces). The target's stable requestId is
  // untouched here: whichever channel is pre-selected receives the
  // caller's original args.requestId unchanged.
  if (host.currentHarness && LOCAL_AGENT_HARNESSES.has(host.currentHarness) && host.agent.localAgentBridgeAvailable()) {
    // Enter attempt runs for every endpoint (as before): list/page/
    // catalog reads below route through the local intercepts once
    // entered, and a failed enter keeps the gateway serving reads.
    const enteredAgent = await host.agent.ensureLocalAgentMode(host.currentHarness)
    if (enteredAgent.ok && (endpoint === 'session/create' || endpoint === 'session/prompt' || endpoint === 'session/cancel')) {
      let ownsLocal = endpoint === 'session/create'
      if (!ownsLocal) {
        const targetId = endpoint === 'session/cancel'
          ? str(args.sessionId || '') || host.addressId(args)
          : host.addressId(args)
        const targetState = targetId ? host.resolve(targetId) : undefined
        if (targetState && !host.pendingCreates.has(targetState.localId) && !host.threads.has(targetState.realId)) {
          // Provenance read (never a write): resolves harness/subagent/
          // mirror markers for a beyond-page target before choosing.
          await host.sidebar.ensureThreadRow(targetState.realId, true).catch(() => undefined)
        }
        ownsLocal = !!targetState && host.agent.localAgentOwnsState(targetState, host.currentHarness)
      }
      if (ownsLocal) {
        return host.agent.call(endpoint, args)
      }
    }
  }
}
