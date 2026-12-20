import type { GatewayTransport } from '../gateway-adapter.ts'
import { resolveWorkspaceProject } from './terminal.ts'
import { bridge, ok, fail, str, workspaceDisplayPath, bytesToBase64 } from './bridge.ts'
import type { RpcResult } from './bridge.ts'

export async function workspaceFiles(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult | undefined> {
  if (endpoint === 'workspaceFiles/read' || endpoint === 'workspaceFiles/stat' || endpoint === 'workspaceFiles/readBytes') {
    const id = str(args.workspaceFileScopeId)
    if (!id || typeof args.path !== 'string' || !args.path || args.path.length > 1024) {
      return fail('文件路径或会话编号无效', 'gateway/bad-request')
    }
    const byteRead = endpoint === 'workspaceFiles/readBytes'
    const options = args.options ?? args
    const byteOffset = options.range?.offset ?? 0
    const byteLength = options.range?.length ?? 64 * 1024 * 1024
    if (byteRead && (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > 64 * 1024 * 1024)) {
      return fail('文件预览字节范围无效', 'gateway/bad-request')
    }
    const offset = byteRead ? 1 : args.range?.offset ?? 1
    const limit = args.range?.limit ?? 5000
    if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
      return fail('文件预览行号或页大小无效', 'gateway/bad-request')
    }
    const state = host.resolve(id)
    if (!(await host.assertSessionInScope(state))) return fail('会话不在当前范围内', 'session/out-of-scope')
    const readFile = bridge().previewFileGrant
    if (!readFile) return fail('文件预览入口不可用', 'workspace-file/unavailable')
    const relativeOrAbsolute = workspaceDisplayPath(args.path).replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1')
    if (relativeOrAbsolute.includes('\0') || relativeOrAbsolute.split('/').includes('..')) {
      return fail('文件路径无效', 'gateway/bad-request')
    }
    const absolute = /^(?:[a-z]:\/|\/)/i.test(relativeOrAbsolute)
    if (!absolute && /^[a-z][a-z\d+.-]*:/i.test(relativeOrAbsolute)) {
      return fail('文件路径无效', 'gateway/bad-request')
    }
    const cwd = workspaceDisplayPath(state.cwd || host.threads.get(state.realId)?.projectPath || host.pendingCreates.get(id)?.cwd).replace(/\\/g, '/')
    if (!absolute && !cwd) return fail('当前会话没有工作目录', 'workspace-file/unavailable')
    let base = cwd
    if (byteRead && !absolute && options.baseFile) {
      const parent = workspaceDisplayPath(options.baseFile).replace(/\\/g, '/')
      if (parent.includes('\0') || parent.split('/').includes('..')) return fail('文件路径无效', 'gateway/bad-request')
      const file = /^(?:[a-z]:\/|\/)/i.test(parent) ? parent : cwd.replace(/\/$/, '') + '/' + parent
      base = file.slice(0, file.lastIndexOf('/'))
    }
    const absolutePath = absolute ? relativeOrAbsolute : base.replace(/\/$/, '') + '/' + relativeOrAbsolute
    if (signal?.aborted) return fail('预览已取消', 'gateway/cancelled')
    const result = await readFile(absolutePath)
    if (signal?.aborted) return fail('预览已取消', 'gateway/cancelled')
    if (!result.ok) return fail('文件不在已授权的项目中，或文件无法读取', 'workspace-file/unavailable')
    const content = result.kind === 'text' ? result.content : undefined
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : result.data
    if (!bytes) return fail('不支持此文件的预览格式', 'workspace-file/unavailable')
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
    const version = bytesToBase64(digest)
    const info = { absolutePath: workspaceDisplayPath(absolutePath), version, bytes: bytes.length }
    if (endpoint === 'workspaceFiles/stat') return ok(info)
    if (byteRead) {
      const data = bytes.slice(byteOffset, byteOffset + byteLength)
      return ok({ ...info, offset: byteOffset, data, eof: byteOffset + data.length >= bytes.length })
    }
    if (typeof content !== 'string') return fail('此文件无法作为文本预览', 'workspace-file/not-text')
    const lines = content ? content.split('\n') : []
    if (lines.at(-1) === '') lines.pop()
    const page = lines.slice(offset - 1, offset - 1 + limit)
    return ok({ ...info, offset, text: page.join('\n'), lines: page.length, eof: offset - 1 + page.length >= lines.length })
  }
  if (endpoint === 'workspaceFiles/list') {
    const id = str((args as any).workspaceFileScopeId || (args as any).sessionId || (args as any)[0] || '')
    const rawPath = typeof (args as any).path === 'string' ? (args as any).path : (typeof (args as any)[1] === 'string' ? (args as any)[1] : '')
    if (!id || rawPath.length > 1024) return fail('文件路径或会话编号无效', 'gateway/bad-request')
    const state = host.resolve(id)
    if (!(await host.assertSessionInScope(state))) return fail('会话不在当前范围内', 'session/out-of-scope')
    const cwd = workspaceDisplayPath(state.cwd || host.threads.get(state.realId)?.projectPath || host.pendingCreates.get(id)?.cwd).replace(/\\/g, '/').replace(/\/$/, '')
    if (!cwd) return fail('当前会话没有工作目录', 'workspace-file/unavailable')
    const relativeOrAbsolute = workspaceDisplayPath(rawPath).replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1')
    if (relativeOrAbsolute.includes('\0') || relativeOrAbsolute.split('/').includes('..')) return fail('文件路径无效', 'gateway/bad-request')
    if (!/^(?:[a-z]:\/|\/)/i.test(relativeOrAbsolute) && /^[a-z][a-z\d+.-]*:/i.test(relativeOrAbsolute)) return fail('文件路径无效', 'gateway/bad-request')
    const rel = /^(?:[a-z]:\/|\/)/i.test(relativeOrAbsolute)
      ? (relativeOrAbsolute.toLowerCase() === cwd.toLowerCase() ? '' : relativeOrAbsolute.toLowerCase().startsWith(cwd.toLowerCase() + '/') ? relativeOrAbsolute.slice(cwd.length + 1) : null)
      : relativeOrAbsolute.replace(/^\/+/, '')
    if (rel === null) return fail('路径不在当前工作区内', 'workspace-file/outside-workspace')
    const project = await resolveWorkspaceProject(cwd)
    if (!project) return fail('当前会话项目不在网关授权目录中', 'workspace-file/unavailable')
    let data: any
    try {
      data = await bridge().api('GET', `/api/projects/${encodeURIComponent(project.id)}/files?path=${encodeURIComponent(rel)}`)
    } catch (error: any) {
      const message = str(error?.message || error)
      if (/不是目录/.test(message)) return fail(message, 'workspace-file/not-directory')
      if (/未知项目|不存在/.test(message)) return fail(message, 'workspace-file/not-found')
      return fail(message, 'workspace-file/unavailable')
    }
    const entries = (Array.isArray(data?.files) ? data.files : []).map((entry: any) => ({
      name: str(entry?.name || ''),
      type: entry?.kind === 'directory' ? 'directory' : entry?.kind === 'file' ? 'file' : 'other',
      ...(typeof entry?.size === 'number' ? { size: entry.size } : {}),
    })).filter((entry: any) => entry.name)
    return ok({ path: rel, entries, truncated: false })
  }
}

// --- officeKit: DSH document preview -----------------------------------
// The forked DSH dock (`sidebar-documentpreview`) renders .docx/.pptx
// through `remote.officeKit.generation` + `remote.officeKit.render`,
// expecting complete PDF bytes with the source file's identity
// (absolutePath + version) and missing-font list. In gateway scope no
// host service implements officeKit (the call used to fall through to
// the gateway and surface as `gateway/invocation-unavailable`, which
// the dock shows as "Office 预览不可用"), so the adapter implements the
// endpoint locally: source bytes are read through the same authorized
// workspaceFiles/readBytes path above (session scope + main-process
// project grant), then converted to PDF by the main process
// (preview:office-pdf, local hidden-window print — no remote service,
// no macros). Native scope keeps the real host service: the transport
// only routes officeKit here outside native mode.
const OFFICE_GENERATION = 'cmc-office-pdf-v1'
const OFFICE_INPUT_MAX_BYTES = 16 * 1024 * 1024
const OFFICE_RENDER_REASONS = ['input-too-large', 'output-too-large', 'invalid-document', 'unsupported-format', 'timeout', 'busy', 'source-changed']

function officeBridge(): { officePdf?: (data: Uint8Array, name: string) => Promise<any> } | undefined {
  try { return bridge() } catch { return undefined }
}

export async function officeKit(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult | undefined> {
  if (endpoint === 'officeKit/generation') {
    // The dock treats any generation failure as "service unavailable",
    // so only advertise a generation when conversion actually exists.
    return officeBridge()?.officePdf
      ? ok(OFFICE_GENERATION)
      : fail('Office 预览不可用。请在运行 DeepSeek Harness 的主机上启用文档预览服务。', 'gateway/service-unavailable')
  }
  if (endpoint !== 'officeKit/render') return undefined
  const scopeId = str(args?.workspaceFileScopeId)
  const path = str(args?.path)
  if (!scopeId || !path || path.length > 1024) {
    return fail('文件路径或会话编号无效', 'gateway/bad-request')
  }
  if (!/\.(?:docx|pptx)$/i.test(path)) {
    return fail('不支持此 Office 文件的预览格式', 'document-render/failed', { reason: 'unsupported-format' })
  }
  const convert = officeBridge()?.officePdf
  if (!convert) {
    return fail('Office 预览不可用。请在运行 DeepSeek Harness 的主机上启用文档预览服务。', 'gateway/service-unavailable')
  }
  if (signal?.aborted) return fail('预览已取消', 'gateway/cancelled')
  // The grant already returns all bytes. Use the version and size from that same read.
  const full = await workspaceFiles(host, 'workspaceFiles/readBytes', {
    workspaceFileScopeId: scopeId,
    path,
    options: { range: { offset: 0, length: OFFICE_INPUT_MAX_BYTES } },
  }, signal)
  if (!full?.ok) return full ?? fail('文件不在已授权的项目中，或文件无法读取', 'workspace-file/unavailable')
  const info: any = full.value
  if (info.bytes > OFFICE_INPUT_MAX_BYTES) return fail('Office 文件超过预览大小上限', 'document-render/failed', { reason: 'input-too-large' })
  const bytes: Uint8Array = info.data
  if (!bytes.length) {
    return fail('Office 文件为空，无法预览', 'document-render/failed', { reason: 'invalid-document' })
  }
  if (signal?.aborted) return fail('预览已取消', 'gateway/cancelled')
  let converted: any
  try {
    converted = await convert(bytes, path.replace(/\\/g, '/').split('/').pop() || path)
  } catch (error: any) {
    return fail(str(error?.message || error || 'Office 转换失败'), 'document-render/failed', { reason: 'failed' })
  }
  if (signal?.aborted) return fail('预览已取消', 'gateway/cancelled')
  const pdfData = converted?.data
  if (!converted?.ok || !ArrayBuffer.isView(pdfData) || !pdfData.byteLength) {
    const code = str(converted?.code || 'failed')
    const reason = OFFICE_RENDER_REASONS.includes(code) ? code : 'failed'
    const message = reason === 'failed' && converted?.code === 'unavailable'
      ? 'Office 预览不可用。请在运行 DeepSeek Harness 的主机上启用文档预览服务。'
      : str(converted?.message || 'Office 转换失败，未生成可用的 PDF。')
    return fail(message, reason === 'failed' && converted?.code === 'unavailable' ? 'gateway/service-unavailable' : 'document-render/failed', reason === 'failed' && converted?.code === 'unavailable' ? {} : { reason })
  }
  const pdf: Uint8Array = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData.buffer, pdfData.byteOffset, pdfData.byteLength)
  return ok({
    missingFonts: [],
    generation: OFFICE_GENERATION,
    offset: 0,
    data: pdf,
    eof: true,
    absolutePath: info.absolutePath,
    version: info.version,
    bytes: bytes.length,
  })
}
