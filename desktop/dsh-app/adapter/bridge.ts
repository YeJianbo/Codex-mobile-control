/**
 * Gateway business-channel primitives for the DSH transport adapter.
 *
 * Everything here talks to the gateway through the Electron main-process
 * bridge (window.dshChat, exposed by preload.js): the long-lived gateway
 * token never enters this renderer, main issues short-lived WS tickets
 * and proxies allowlisted API/upload calls. The local direct channels
 * (native DSH passthrough, local Codex sidecar, local AgentHost sidecar)
 * ride the same bridge object but are routed separately in
 * gateway-adapter.ts — see adapter/actions.ts for the routing table.
 */

type Bridge = {
  // gatewaySession is the main process's opaque per-credential generation
  // id (never token material): same-origin credential changes (token
  // rotation at the same port) mint a new generation so the renderer can
  // clear its replay cursor. Optional for preview/legacy mains, which
  // scope the cursor by endpoint identity alone.
  ticket: () => Promise<{ ticket: string; port: number; secure: boolean; gatewaySession?: string }>
  api: (method: string, path: string, body?: any) => Promise<any>
  upload?: (upload: { kind: 'image' | 'file'; name: string; mime: string; data: Uint8Array }) => Promise<any>
  previewFileGrant?: (path: string) => Promise<{ ok: boolean; kind?: string; content?: string; data?: Uint8Array<ArrayBuffer> }>
  // Local Office -> PDF conversion (main-process hidden-window print of
  // locally parsed HTML). Absent in preview/legacy mains, where the
  // officeKit adapter endpoint reports the service as unavailable.
  officePdf?: (data: Uint8Array, name: string) => Promise<{ ok: boolean; code?: string; message?: string; data?: Uint8Array }>
  attachment?: (kind: 'image' | 'file', id: string) => Promise<{ data: any; mime: string }>
  // Durable ui-settings-general acknowledgement store (main-process IPC,
  // one JSON file per install). Absent in preview builds.
  uiNoticeGet?: () => Promise<any>
  uiNoticeSet?: (value: string) => Promise<any>
  // Durable settings document store (main-process IPC, one JSON file per
  // install): user values per served namespace, the disabled-plugin list
  // (registration ids), and mirrored localStorage entries that must
  // survive the preview server's temporary ports. Absent in preview
  // builds, where settings fall back to per-origin localStorage.
  settingsStoreGet?: () => Promise<any>
  settingsStoreSet?: (doc: any) => Promise<any>
  // Client-plugin inventory + enablement (main-process IPC backed by the
  // preview server's scan: registration ids, load warnings, durable
  // disabled set). Absent in preview builds.
  pluginInventory?: () => Promise<any>
  pluginSetEnabled?: (id: string, enabled: boolean) => Promise<any>
  // Native DSH passthrough (Electron shell only): main-process mediated
  // calls to the running native DSH Host. Every method resolves an
  // {ok, value | code, message} envelope; follow frames arrive via
  // onNativeEvent. Absent in browser preview builds, where the gateway
  // transport below serves every harness including deepseek.
  nativeEnter?: () => Promise<any>
  nativeExit?: () => Promise<any>
  nativeCall?: (op: string, payload: any) => Promise<any>
  nativeFollowOpen?: (followId: string, sessionId: string) => Promise<any>
  nativeFollowClose?: (followId: string) => void
  onNativeEvent?: (callback: (payload: any) => void) => unknown
  // Local Codex sidecar (Codex scope only): main-process mediated calls to
  // the Node sidecar running desktopLocalTransport.js. Every method resolves
  // an {ok, value | code, message} envelope; projected GatewayEvents and
  // sidecar exit notices arrive via onLocalCodexEvent. Absent in browser
  // preview builds, where the gateway transport serves Codex.
  localCodexEnter?: () => Promise<any>
  localCodexExit?: () => Promise<any>
  localCodexCall?: (method: string, params: any) => Promise<any>
  onLocalCodexEvent?: (callback: (payload: any) => void) => unknown
  // Local AgentHost sidecar (LOCAL_AGENT_HARNESSES only): main-process
  // mediated calls to the Node sidecar running desktopLocalAgentTransport.js,
  // which attaches to the same AgentHost the gateway uses. Absent until the
  // shell main process wires it; lifecycle below then stays a no-op and the
  // gateway transport serves these harnesses unchanged.
  localAgentEnter?: (harness: string) => Promise<any>
  localAgentExit?: (harness: string) => Promise<any>
  localAgentCall?: (harness: string, method: string, params: any) => Promise<any>
  onLocalAgentEvent?: (callback: (payload: any) => void) => unknown
}
type RpcResult<T = any> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; details: object } }
type WireEvent = { type: string; seq: number; time: number; data: any; ignorable?: true; surfaceOp?: any; sourceEventSeqs?: number[] }
/** Upstream `session.page`/`follow` window budget (session-controller types.ts SessionPageRequest). */
type HistoryBudget = { maxMessages: number; turnWindow?: { minMessages: number; minTurns: number } }
type Block = { kind: 'text' | 'reasoning'; text: string; tag?: string } | { kind: 'tool-call'; id: string; name: string; arguments: string }

const bridge = (): Bridge => {
  const host = window as unknown as { dshChat?: Bridge }
  if (!host.dshChat) throw new Error('CMC gateway bridge unavailable: open this page inside the Codex Control desktop shell')
  return host.dshChat
}
const ok = <T,>(value: T): RpcResult<T> => ({ ok: true, value })
const fail = (message: string, code = 'gateway/internal', details: object = {}): RpcResult<never> => ({ ok: false, error: { code, message, details } })
const str = (v: unknown): string => typeof v === 'string' ? v : v == null ? '' : String(v)
// Desktop Codex can report extended-length Windows paths for the same project.
function workspaceDisplayPath(value: unknown): string {
  const path = str(value)
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)) return path
  return path.replace(/\//g, '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
}
function workspacePathKey(value: unknown): string {
  const path = workspaceDisplayPath(value)
  if (!/^(?:[a-z]:\\|\\\\)/i.test(path)) return path
  return path.replace(/\\+$/, '').toLowerCase()
}
const numTime = (v: unknown): number => {
  if (typeof v === 'number') return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
  const parsed = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now()
}
const requestId = () => `gw-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
// History-loaded sessions seed wire seqs at this base so older pages can
// prepend below the first window; pending sessions stay 0-based until
// their first history load lifts the space (see prependSegment).
const HISTORY_SEQ_BASE = 10000000

const readStorage = (key: string): string => { try { return localStorage.getItem(key) || '' } catch { return '' } }
const writeStorage = (key: string, value: string): void => { try { localStorage.setItem(key, value) } catch { /* storage unavailable */ } }
const bytesToBase64 = (bytes: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(out)
}
const base64ToBytes = (data: string): Uint8Array => {
  const bin = atob(data)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
const mediaTypeOfImageId = (id: string): string => {
  const ext = id.split('.').pop()?.toLowerCase() || ''
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/png'
}
const normalizeImageMediaType = (mime: string): string => mime === 'image/jpg' ? 'image/jpeg' : mime

export { bridge, ok, fail, str, workspaceDisplayPath, workspacePathKey, numTime, requestId, HISTORY_SEQ_BASE, readStorage, writeStorage, bytesToBase64, base64ToBytes, mediaTypeOfImageId, normalizeImageMediaType }
export type { Bridge, RpcResult, WireEvent, HistoryBudget, Block }
