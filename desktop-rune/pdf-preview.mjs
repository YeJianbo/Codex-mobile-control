import { open, realpath, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../server/package.json', import.meta.url))
const maxBytes = 32 * 1024 * 1024
const maxDimension = 1400
const maxDocs = 2
const maxRendered = 8
const userMessages = new Set(['请选择本地 PDF 文件', 'PDF 预览支持 32 MB 以内的文件', 'PDF 页码超出范围'])

let depsPromise = null
function loadDeps() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const { createCanvas } = require('@napi-rs/canvas')
      const library = require.resolve('pdfjs-dist/legacy/build/pdf.mjs')
      const { getDocument } = await import(pathToFileURL(library).href)
      const assets = path.resolve(path.dirname(library), '../..')
      return { createCanvas, getDocument, assets }
    })()
  }
  return depsPromise
}

const stampOf = info => `${info.size}:${Math.round(info.mtimeMs)}:${Math.round(info.ctimeMs)}`

const docs = new Map()
const rendered = new Map()

function evictRendered(canonical) {
  const prefix = canonical + '\n'
  for (const key of rendered.keys()) {
    if (key.startsWith(prefix)) rendered.delete(key)
  }
}

async function readBytes(canonical, info) {
  const input = await open(canonical, 'r')
  try {
    const data = new Uint8Array(info.size)
    const { bytesRead } = await input.read(data, 0, data.length, 0)
    return data.subarray(0, bytesRead)
  } finally {
    await input.close()
  }
}

async function getDocumentFor(canonical, stamp, info) {
  const hit = docs.get(canonical)
  if (hit && hit.stamp === stamp) {
    docs.delete(canonical)
    docs.set(canonical, hit)
    return hit.pdf
  }
  if (hit) {
    docs.delete(canonical)
    evictRendered(canonical)
    await hit.task.destroy().catch(() => {})
  }
  while (docs.size >= maxDocs) {
    const [oldestKey, oldest] = docs.entries().next().value
    docs.delete(oldestKey)
    evictRendered(oldestKey)
    await oldest.task.destroy().catch(() => {})
  }
  const { getDocument, assets } = await loadDeps()
  const data = await readBytes(canonical, info)
  const task = getDocument({
    data, isEvalSupported: false, enableXfa: false, maxImageSize: 16_000_000,
    cMapUrl: path.join(assets, 'cmaps') + path.sep,
    standardFontDataUrl: path.join(assets, 'standard_fonts') + path.sep,
  })
  const pdf = await task.promise
  docs.set(canonical, { stamp, task, pdf })
  return pdf
}

async function renderPage(file, index) {
  if (!/^[A-Za-z]:[\\/][^:]*\.pdf$/i.test(file)) {
    throw new Error('请选择本地 PDF 文件')
  }
  const canonical = await realpath(file)
  if (!/^[A-Za-z]:[\\/][^:]*\.pdf$/i.test(canonical)) {
    throw new Error('请选择本地 PDF 文件')
  }
  if (!Number.isInteger(index) || index < 1) throw new Error('PDF 页码超出范围')

  const info = await stat(canonical)
  if (!info.isFile() || info.size > maxBytes) throw new Error('PDF 预览支持 32 MB 以内的文件')
  const stamp = stampOf(info)
  const cacheKey = canonical + '\n' + stamp + '\n' + index
  const cached = rendered.get(cacheKey)
  if (cached) {
    rendered.delete(cacheKey)
    rendered.set(cacheKey, cached)
    return cached
  }

  const pdf = await getDocumentFor(canonical, stamp, info)
  const effective = Math.min(index, pdf.numPages)
  const page = await pdf.getPage(effective)
  const size = page.getViewport({ scale: 1 })
  const scale = maxDimension / Math.max(size.width, size.height)
  const viewport = page.getViewport({ scale })
  const { createCanvas } = await loadDeps()
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)))
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
  const result = {
    pages: pdf.numPages, page: effective, width: canvas.width, height: canvas.height,
    mime: 'image/png', stamp, image: canvas.toBuffer('image/png').toString('base64'),
  }
  rendered.set(cacheKey, result)
  while (rendered.size > maxRendered) rendered.delete(rendered.keys().next().value)
  return result
}

function userMessage(error) {
  if (error.name === 'PasswordException') return 'PDF 需要密码才能打开'
  if (error.name === 'InvalidPDFException') return 'PDF 文件无法读取'
  if (error.code === 'ENOENT') return '找不到 PDF 文件'
  if (userMessages.has(error.message)) return error.message
  return '无法渲染 PDF'
}

if (process.argv[2] !== undefined) {
  try {
    const response = await renderPage(process.argv[2], Number(process.argv[3]))
    process.stdout.write(JSON.stringify(response))
  } catch (error) {
    process.stdout.write(JSON.stringify({ message: userMessage(error) }))
  }
} else {
  // Resident worker: JSON lines in, JSON lines out. Keep stdout pure by
  // sending library logging to stderr.
  console.log = (...args) => console.error(...args)
  console.info = (...args) => console.error(...args)
  console.warn = (...args) => console.error(...args)
  console.debug = (...args) => console.error(...args)
  process.stdout.on('error', () => process.exit(0))
  let chain = Promise.resolve()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', line => {
    if (!line.trim()) return
    let request
    try { request = JSON.parse(line) } catch { return }
    chain = chain.then(async () => {
      let out
      try {
        out = { id: request.id, ...(await renderPage(request.path, Number(request.page))) }
        if (request.metadata) delete out.image
      } catch (error) {
        out = { id: request.id, message: userMessage(error) }
      }
      process.stdout.write(JSON.stringify(out) + '\n')
    }).catch(() => {})
  })
  lines.on('close', () => process.exit(0))
}
