import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, ok, fail, str } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { settingsRpc } from './rpc-settings.ts'
import { sessionsRpc } from './rpc-sessions.ts'
import { goalsRpc } from './rpc-goals.ts'
import { workspaceRpc } from './rpc-workspace.ts'

type Route = (host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal) => Promise<RpcResult>

const routes = new Map<string, Route>([
  ['settings', settingsRpc],
  ['pluginManager', settingsRpc],
  ['pluginInventory', settingsRpc],
  ['session', sessionsRpc],
  ['models', sessionsRpc],
  ['sessionStatus', sessionsRpc],
  ['fileUploads', sessionsRpc],
  ['goals', goalsRpc],
  ['workspace', workspaceRpc],
])

export async function dispatchGateway(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult> {
  const route = routes.get(endpoint.split('/', 1)[0])
  if (route) return route(host, endpoint, args, signal)
  if (endpoint === '$events/result') return ok(null)
  // Stage-4 third-party DSH plugin RPC fallback: dsh-plugins/*
  // endpoints forward verbatim to the gateway cordis host's
  // controlled /api/dsh-plugins/* surface via the main-owned
  // bridge (token never enters the renderer). Everything else
  // keeps the historical unsupported-endpoint failure.
  const pluginPath = endpoint.startsWith('dsh-plugins/')
    ? `/api/dsh-plugins/${endpoint.slice('dsh-plugins/'.length)}`
    : null
  if (!pluginPath) return fail(`gateway adapter: unsupported endpoint ${endpoint}`)
  try {
    const value = await bridge().api('POST', pluginPath, {args})
    return ok(value)
  } catch (error: any) {
    return fail(str(error?.message || error), 'dsh-plugins/unavailable')
  }
}
