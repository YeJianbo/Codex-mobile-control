import { hostBus } from '../host-bus'
/**
 * Files domain: composer attachment staging for both channels.
 *
 * Bytes always stage through the gateway upload lease via the main-owned
 * bridge (the shared AgentHost resolves gateway upload ids against that
 * lease), so this module is the one place where direct-mode prompts still
 * depend on the gateway being reachable. When it is not, uploads fail
 * with an explicit offline hint (stage 1) instead of a silent drop;
 * plain-text direct prompts never touch this module. Receipts captured
 * while the gateway was online keep working as id refs.
 */
import { bridge, str, base64ToBytes, mediaTypeOfImageId, normalizeImageMediaType } from './bridge.ts'

type GwImageMeta = { width: number; height: number; bytes: number; mediaType: string }
const gwImageDims = new Map<string, GwImageMeta>()
// Message-list thumbnails must never take the raw capture size as their
// layout box: a 4000px-wide photo stretches the timeline row, a tall
// screenshot runs away vertically, and a 0x0 unknown size collapses the
// row and then jumps when the real bitmap arrives. Clamp the placeholder
// into a fixed box preserving aspect; unknown sizes reserve a 4:3 box.
// The cached meta keeps the original dimensions for the full-size
// preview, which resolves bytes through the attachment id.
const IMAGE_THUMB_MAX_WIDTH = 640
const IMAGE_THUMB_MAX_HEIGHT = 480
const IMAGE_THUMB_PLACEHOLDER = { width: 480, height: 360 }
function imageThumbnailDims(width: number, height: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { ...IMAGE_THUMB_PLACEHOLDER }
  const scale = Math.min(1, IMAGE_THUMB_MAX_WIDTH / width, IMAGE_THUMB_MAX_HEIGHT / height)
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}
type GwReceipt = { kind: 'image' | 'file'; id: string; name: string; mime: string; size: number; mediaType?: string }
const gwReceipts = new Map<string, GwReceipt>()
let gwReceiptSeq = 0
async function probeDims(bytes: Uint8Array, mime: string): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap !== 'function') return { width: 0, height: 0 }
  try {
    const bitmap = await createImageBitmap(new Blob([bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : bytes.slice()], { type: mime }))
    const dims = { width: bitmap.width, height: bitmap.height }
    bitmap.close?.()
    return dims
  } catch { return { width: 0, height: 0 } }
}
async function probeImageMeta(id: string): Promise<GwImageMeta> {
  const cached = gwImageDims.get(id)
  if (cached) return cached
  const fallback: GwImageMeta = { width: 0, height: 0, bytes: 0, mediaType: mediaTypeOfImageId(id) }
  try {
    const result = await bridge().attachment?.('image', id)
    const bytes = result?.data instanceof Uint8Array ? result.data : new Uint8Array(result?.data || [])
    // Do not cache failures: an empty/failed fetch (gateway briefly
    // unreachable) must not pin the image at 0x0 for the whole session —
    // the next prefetch retries and can still learn the real size.
    if (!bytes.length) return fallback
    const dims = await probeDims(bytes, result?.mime || fallback.mediaType)
    const meta: GwImageMeta = { width: dims.width, height: dims.height, bytes: bytes.length, mediaType: fallback.mediaType }
    gwImageDims.set(id, meta)
    return meta
  } catch { return fallback }
}
// One upload path for the background carrier hook, the fileUploads/upload
// Remote fallback, and inline prompt images: bytes go through the Electron
// bridge (dshChat.upload, owner-pinned by the main process); the returned
// gateway id becomes the durable attachment ref and a session-scoped
// receipt the prompt path resolves back to gateway image/file inputs.
// Direct-mode attachment uploads are staged by the gateway (the only
// upload lease the shared host resolves ids against). When the gateway
// is unreachable the upload fails in the main process; surface that
// explicitly instead of a generic failure or a silent drop — plain-text
// direct prompts never touch this path and keep working offline.
const GATEWAY_OFFLINE_ATTACHMENT_MESSAGE = '网关离线，附件上传暂不可用（纯文本对话不受影响）'
const gatewayOfflineUploadPattern = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|connect|请求超时|网关请求超时|离线/i
function isGatewayOfflineUploadError(error: unknown): boolean {
  return gatewayOfflineUploadPattern.test(str((error as any)?.message || error))
}
async function uploadViaBridge(input: { kind: 'image' | 'file'; name: string; mime: string; data: Uint8Array }): Promise<any> {
  const upload = bridge().upload
  if (typeof upload !== 'function') throw new Error(GATEWAY_OFFLINE_ATTACHMENT_MESSAGE)
  let result: any
  try {
    result = await upload({ kind: input.kind, name: input.name, mime: input.mime, data: input.data })
  } catch (error: any) {
    if (isGatewayOfflineUploadError(error)) throw new Error(GATEWAY_OFFLINE_ATTACHMENT_MESSAGE)
    throw error
  }
  const id = str(result?.id)
  if (!id) throw new Error('上传未返回附件编号')
  const receiptId = `gw-receipt-${++gwReceiptSeq}-${Math.random().toString(36).slice(2, 10)}`
  if (input.kind === 'image') {
    const mediaType = normalizeImageMediaType(input.mime)
    const dims = await probeDims(input.data, mediaType)
    gwImageDims.set(id, { width: dims.width, height: dims.height, bytes: input.data.length, mediaType })
    const name = str(result?.name) || input.name
    gwReceipts.set(receiptId, { kind: 'image', id, name, mime: mediaType, size: input.data.length, mediaType })
    return { receiptId, image: { attachmentId: id, mediaType, bytes: input.data.length, width: dims.width, height: dims.height, name } }
  }
  const size = Number(result?.size) || input.data.length
  const name = str(result?.name) || input.name
  gwReceipts.set(receiptId, { kind: 'file', id, name, mime: str(result?.mime) || input.mime, size })
  return { receiptId, file: { attachmentId: id, name, bytes: size } }
}
// Background upload carrier hook: the forked client's FileUploadRuntime
// reads window.__DSH_FILE_UPLOAD__ before Cordis boots and POSTs raw Blobs
// to `api/session/uploadFileBinary?sessionId&mediaType&name`. Route those
// to the same bridge upload so composer attachments stage real gateway
// uploads with progress-free (indeterminate) responses in the exact
// RemoteResult wire shape the runtime parses.
const gwFileUploadFetch = async (input: any, init: any = {}): Promise<Response> => {
  try {
    const url = new URL(str(input), location.href)
    const mediaType = url.searchParams.get('mediaType') || undefined
    const queryName = url.searchParams.get('name') || undefined
    const body = init.body
    const bytes = body instanceof Blob
      ? new Uint8Array(await body.arrayBuffer())
      : body instanceof Uint8Array ? body
        : body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array()
    const mime = mediaType || (body instanceof Blob ? body.type : '') || str(init.headers?.['content-type'] || init.headers?.['Content-Type']) || 'application/octet-stream'
    const value = await uploadViaBridge({
      kind: mediaType ? 'image' : 'file',
      name: queryName || (body instanceof Blob && typeof (body as any).name === 'string' ? (body as any).name : '') || '附件',
      mime,
      data: bytes,
    })
    return new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  } catch (error: any) {
    return new Response(JSON.stringify({ ok: false, error: { code: 'upload/failed', message: str(error?.message || error), details: {} } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
}
;(window as any).__DSH_FILE_UPLOAD__ = { fetch: gwFileUploadFetch }
// Direct (local sidecar) prompt attachments: resolve composer parts to the
// same gateway upload id refs the gateway prompt path sends, BEFORE any
// sidecar write is attempted. Receipts map through gwReceipts (populated
// by uploadViaBridge), inline image data uploads through the bridge, and
// attachment parts carry gateway ids only — never client paths. Any
// image/file part that cannot be resolved fails here instead of being
// silently dropped, and no fallback to another channel happens after a
// direct write has been attempted (the caller sends exactly once).
type DirectPromptAttachments = { images: { id: string; name: string }[]; files: { id: string; name: string; mime: string; size: number }[] }
async function resolveDirectPromptAttachments(parts: any[]): Promise<({ ok: true } & DirectPromptAttachments) | { ok: false; message: string; code: string }> {
  const images: DirectPromptAttachments['images'] = []
  const files: DirectPromptAttachments['files'] = []
  for (const part of parts) {
    if (!part || (part.type !== 'image' && part.type !== 'file')) continue
    if (typeof part.receiptId === 'string' && part.receiptId) {
      const receipt = gwReceipts.get(part.receiptId)
      if (!receipt) return { ok: false, message: '附件已失效，请重新添加', code: 'attachment/missing-receipt' }
      if (receipt.kind === 'image') images.push({ id: receipt.id, name: receipt.name })
      else files.push({ id: receipt.id, name: receipt.name, mime: receipt.mime, size: receipt.size })
    } else if (part.type === 'image' && typeof part.data === 'string' && part.data) {
      try {
        const value = await uploadViaBridge({ kind: 'image', name: str(part.name) || '图片', mime: normalizeImageMediaType(str(part.mediaType) || 'image/png'), data: base64ToBytes(part.data) })
        images.push({ id: value.image.attachmentId, name: value.image.name || str(part.name) || '图片' })
      } catch (error: any) {
        const message = str(error?.message || error)
        if (message === GATEWAY_OFFLINE_ATTACHMENT_MESSAGE || isGatewayOfflineUploadError(error)) {
          return { ok: false, message: GATEWAY_OFFLINE_ATTACHMENT_MESSAGE, code: 'attachment/gateway-offline' }
        }
        return { ok: false, message: '图片附件上传失败，请重新添加', code: 'attachment/unavailable' }
      }
    } else if (part.attachment?.attachmentId) {
      const aid = str(part.attachment.attachmentId)
      if (!aid || /[\\/]/.test(aid)) return { ok: false, message: '附件编号无效，请重新添加', code: 'attachment/unsupported' }
      if (/\.(png|jpe?g|gif|webp)$/i.test(aid)) images.push({ id: aid, name: str(part.attachment.name) || '图片' })
      else if (part.type === 'file') files.push({ id: aid, name: str(part.attachment.name) || '附件', mime: 'application/octet-stream', size: Number(part.attachment.bytes) || 0 })
      else return { ok: false, message: '图片附件格式不受支持，请转换为 PNG、JPEG、GIF 或 WebP 后重新添加', code: 'attachment/unsupported' }
    } else {
      return { ok: false, message: '附件已失效，请重新添加', code: 'attachment/missing-receipt' }
    }
  }
  if (images.length > 8) return { ok: false, message: '每条消息最多 8 张图片', code: 'attachment/too-many' }
  if (files.length > 8) return { ok: false, message: '每条消息最多 8 个文件', code: 'attachment/too-many' }
  return { ok: true, images, files }
}

export { gwImageDims, gwReceipts, probeImageMeta, imageThumbnailDims, IMAGE_THUMB_MAX_WIDTH, IMAGE_THUMB_MAX_HEIGHT, IMAGE_THUMB_PLACEHOLDER, GATEWAY_OFFLINE_ATTACHMENT_MESSAGE, isGatewayOfflineUploadError, uploadViaBridge, gwFileUploadFetch, resolveDirectPromptAttachments, installFilePreview, installSettingsRelay }
export type { GwImageMeta, GwReceipt, DirectPromptAttachments }

// --- Shell UI relays formerly shipped by patches/management-ui.js ---------
// The management overlay and its injected UI script are gone (stage 2);
// the two behaviors other code still relies on live here instead: local
// file links open through the native DSH document preview (the
// @cmc/file-preview plugin relays them to ctx.sidebarRight.openResource,
// so rendering, tabs and close live in the DSH right dock — never in a
// renderer-owned panel), and cmc:open-settings / the native settings
// popover 模型 row route to the @cmc/model-accounts panel via
// cmc:open-panel. Neither reads any gateway token, and file bytes still
// reach the preview only through the workspaceFiles/read RPC, whose
// main-process grant (preview:file-grant) enforces project containment.

function citationLine(value: string): number | undefined {
  const line = Number(value)
  return Number.isSafeInteger(line) && line >= 1 ? line : undefined
}

// A cited range resolves to its start line: the native dock takes a
// single line param, matching ZCode's markdown file-link handling.
function citationRangeStart(startText: string, endText?: string): number | undefined {
  const start = citationLine(startText)
  if (start === undefined) return undefined
  if (endText !== undefined) {
    const end = citationLine(endText)
    if (end === undefined || end < start) return undefined
  }
  return start
}

// File targets in tool rows and assistant text carry their cited line as
// a `path:<n>` / `path:L<n>` / `path:<n>-<m>` suffix or a `#L<n>` /
// `#L<n>-<m>` fragment. The native preview plugin already forwards a
// line param to the right dock, so the relay must parse it here instead
// of dropping it (opening the file top for every line citation) or
// rejecting `:line` plain paths outright. Only the line is parsed here;
// path validity (extension shape here, containment in the plugin and
// the main-process grant) is unchanged.
function localFileTargetFromHref(href: string): { filePath: string; line?: number } {
  if (!href) return { filePath: '' }
  if (href.indexOf('file:') === 0) {
    try {
      const url = new URL(href)
      const hash = url.hash.match(/^#(?:L)?(\d+)(?:-(?:L)?(\d+))?$/i)
      const line = hash ? citationRangeStart(hash[1], hash[2]) : undefined
      return {
        filePath: decodeURIComponent(url.pathname).replace(/^\/([a-zA-Z]:)/, '$1'),
        ...(line ? { line } : {}),
      }
    } catch { return { filePath: '' } }
  }
  if (/^[a-zA-Z]:[\\/]/.test(href) || href.indexOf('/') === 0) {
    const [beforeHash, fragment] = href.split('#', 2)
    const cleanWithSuffix = beforeHash.split('?')[0]
    const suffix = cleanWithSuffix.match(/:(?:L)?(\d+)(?:-(?:L)?(\d+))?$/i)
    const stripped = suffix ? cleanWithSuffix.slice(0, -suffix[0].length) : cleanWithSuffix
    const clean = suffix && /\.[a-z0-9]{1,10}$/i.test(stripped) ? stripped : cleanWithSuffix
    if (!/\.[a-z0-9]{1,10}$/i.test(clean)) return { filePath: '' }
    const frag = fragment?.match(/^(?:L)?(\d+)(?:-(?:L)?(\d+))?$/i)
    const line = (frag ? citationRangeStart(frag[1], frag[2]) : undefined)
      ?? (suffix && clean !== cleanWithSuffix ? citationRangeStart(suffix[1], suffix[2]) : undefined)
    return { filePath: clean, ...(line ? { line } : {}) }
  }
  return { filePath: '' }
}

// Native preview relay: hand the path to the @cmc/file-preview plugin,
// which opens it through ctx.sidebarRight.openResource in the DSH right
// dock. The plugin acks synchronously (dispatchEvent is synchronous), so
// the click is only swallowed when the native open actually engaged;
// when it did not (no mounted session, invalid path, plugin absent) the
// click falls through to the native handler/default untouched and no
// renderer-owned panel is shown in its place.
function requestNativeFilePreview(filePath: string, line?: number): boolean {
  if (typeof window?.dispatchEvent !== 'function' || typeof window?.addEventListener !== 'function') return false
  return hostBus().requestWithAck('cmc:open-file-preview', { path: filePath, ...(line ? { line } : {}) })?.ok === true
}

let filePreviewInstalled = false
function installFilePreview(): void {
  if (filePreviewInstalled || typeof document?.addEventListener !== 'function') return
  filePreviewInstalled = true
  document.addEventListener('click', (event) => {
    const anchor = (event.target as any)?.closest?.('a[href]') as HTMLAnchorElement | null
    let target = { filePath: '' } as ReturnType<typeof localFileTargetFromHref>
    if (anchor && !(anchor as any).dataset?.cmcPreviewBypass) target = localFileTargetFromHref(anchor.getAttribute('href') || '')
    if (!target.filePath) {
      // Only identified read/edit tool-row file buttons: inside a [data-tool]
      // row and carrying the upstream fileLink/fileTargetLink class. Project
      // tree and workspace buttons (no such ancestor/class) stay untouched.
      const button = (event.target as any)?.closest?.('button') as HTMLButtonElement | null
      const className = typeof button?.className === 'string' ? button.className : ''
      const isToolFileButton = Boolean(button?.closest?.('[data-tool]'))
        && (className.includes('_fileLink') || className.includes('_fileTargetLink'))
      if (isToolFileButton) target = localFileTargetFromHref(button?.getAttribute('title') || '')
    }
    if (!target.filePath) return
    if (!requestNativeFilePreview(target.filePath, target.line)) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation?.()
  }, true)
}

function nativeSettingsTrigger(): HTMLButtonElement | null {
  const buttons = document.querySelectorAll('button[aria-haspopup="dialog"]')
  for (const button of buttons) {
    const label = ((button as HTMLElement).getAttribute('aria-label') || button.textContent || '').trim()
    if (label === '设置' || label === 'Settings') return button as HTMLButtonElement
  }
  return null
}

let settingsRelayInstalled = false
function installSettingsRelay(): void {
  if (settingsRelayInstalled || typeof window?.addEventListener !== 'function') return
  settingsRelayInstalled = true
  const openModelAccounts = () => {
    hostBus().emit('cmc:open-panel', {kind:'models'})
  }
  window.addEventListener('cmc:open-settings', (event: any) => {
    if (event.detail?.page === 'models') { openModelAccounts(); return }
    if (document.querySelector('[data-shortcut-modal="settings"]')) return
    nativeSettingsTrigger()?.click()
  })
  // Native settings popover 模型 row -> real model-accounts panel.
  if (typeof document?.addEventListener !== 'function') return
  document.addEventListener('click', (event) => {
    const panel = document.querySelector('[data-shortcut-modal="settings"]')
    if (!panel || !(event.target as any)?.closest) return
    if (!panel.contains(event.target as Node)) return
    const nav = panel.querySelector('nav')
    if (!nav || !nav.contains(event.target as Node)) return
    const row = (event.target as any).closest('button, a, [role="button"], [role="tab"]')
    const text = row?.textContent?.trim()
    if (!row || (text !== '模型' && text !== 'Models')) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation?.()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
    setTimeout(openModelAccounts, 60)
  }, true)
}
