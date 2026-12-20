import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {scanPackages} from './preview-server.mjs'
import {applyOpenSessionPatch} from './patches/open-session.mjs'
import {buildCmcPlugins} from './build-cmc-plugins.mjs'
import {applyRuntimeMetricsPatch} from './patches/runtime-metrics.mjs'
import {applyWorkspacePaginationPatch} from './patches/workspace-pagination.mjs'
import {applyConversationHistoryScrollPatch} from './patches/conversation-history-scroll.mjs'
import {applyContextMenuAnchorPatch} from './patches/context-menu-anchor.mjs'
import {applySubagentPaginationPatch} from './patches/subagent-pagination.mjs'
import {applySessionListBatchPatch} from './patches/session-list-batch.mjs'
import {applyWorkspaceBatchPatch} from './patches/workspace-batch.mjs'
import {applySubagentCountPatch} from './patches/subagent-count.mjs'
import {applySubagentLiveStatePatch} from './patches/subagent-live-state.mjs'
import {applySubagentMetaPatch} from './patches/subagent-meta.mjs'
import {applyManageGroupPatch} from './patches/manage-group.mjs'

const here = import.meta.dirname
const lock = JSON.parse(fs.readFileSync(path.join(here, 'source-lock.json'), 'utf8'))
const frontend = '@deepseek-ai/dsh-web-frontend'
const run = promisify(execFile)
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'

export function hasPreparedAssets() {
  if (!fs.existsSync(path.join(here, 'dist', 'index.html'))) return false
  // The brand plugin now depends on per-event navigation acceptance.
  const workflow = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-workflow-run', 'lib', 'client.js')
  if (!fs.existsSync(workflow) || fs.readFileSync(workflow, 'utf8').includes('__cmcOpenSessionHandled')) return false
  const installed = new Set(scanPackages([path.join(here, 'plugins-lib')]).map(({id}) => id))
  return installed.has('@deepseek-ai/dsh-client-modules') && installed.has('@cmc/brand') &&
    !installed.has('@deepseek-ai/dsh-client-ui-brand-official')
}

async function unpackPackage(cache, name) {
  const leaf = name.split('/').at(-1)
  const directory = path.join(cache, leaf)
  const url = `https://registry.npmjs.org/${name}/-/${leaf}-${lock.version}.tgz`
  const response = await fetch(url, {signal: AbortSignal.timeout(30000)})
  if (!response.ok) throw new Error(`Download failed for ${name}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const digest = createHash('sha512').update(bytes).digest('base64')
  if (digest !== lock.packages[name]) throw new Error(`Integrity check failed for ${name}@${lock.version}`)
  const archive = path.join(directory, 'package.tgz')
  fs.mkdirSync(directory)
  fs.writeFileSync(archive, bytes)
  await run(tar, ['-xf', archive, '-C', directory], {windowsHide: true})
  return path.join(directory, 'package')
}

function copyClient(module, target) {
  const destination = path.join(target, module.id.replaceAll('/', '__'))
  const clientDir = path.dirname(module.clientPath)
  const output = path.join(destination, path.relative(module.dir, clientDir))
  fs.mkdirSync(output, {recursive: true})
  fs.copyFileSync(path.join(module.dir, 'package.json'), path.join(destination, 'package.json'))
  for (const entry of fs.readdirSync(clientDir, {withFileTypes: true})) {
    if (entry.name === 'assets' && entry.isDirectory()) {
      fs.cpSync(path.join(clientDir, entry.name), path.join(output, entry.name), {recursive: true})
    } else if (entry.isFile() && /^client(?:\.[\w.-]+)?\.js$/.test(entry.name)) {
      fs.copyFileSync(path.join(clientDir, entry.name), path.join(output, entry.name))
    }
  }
  if (module.id === '@deepseek-ai/dsh-client-ui-sidebar') {
    patchBrandIdentity(path.join(output, path.basename(module.clientPath)))
  }
  if (module.id === '@deepseek-ai/dsh-client-ui-model-selection') {
    const file = path.join(output, path.basename(module.clientPath))
    let source = fs.readFileSync(file, 'utf8')
    // A catalog default belongs to a new composer. Existing sessions display
    // the reported model even when it is absent from the current catalog.
    // rc1 emit is compact (no spaces, backtick literals) and the catalog
    // default moved behind `defaultSelection`; `selection` may stay
    // undefined, which the upstream routable guard and `current ?? null`
    // already handle, so no null-selection guard pair is needed any more.
    for (const [from, to] of [
      ['const intended=projected?.next??defaultSelection', 'const intended=projected?.next??projected?.lastUsed??(this.isBlank()?defaultSelection:void 0)'],
      ['const selection=projected.next??defaultSelection', 'const selection=intended'],
      ['current:catalog.value===null?null:this.store.getSnapshot().current', 'current:intended??null'],
      ['const effortLabel=currentChoice===void 0?void 0:', 'const effortLabel=currentChoice===void 0?state.retainedEffort:'],
      ['const waiting=currentChoice===void 0&&state.status===`loading`', 'const waiting=state.current===null&&state.status===`loading`'],
      ['currentChoice?.model.name??t(`trigger.fallback`)', 'currentChoice?.model.name??(state.current?.model.split("::").at(-1)||t(`trigger.fallback`))'],
      ['currentChoice===void 0?t(`trigger.selectAria`)', 'state.current===null?t(`trigger.selectAria`)'],
    ]) {
      if (source.includes(to)) continue
      if (!source.includes(from)) throw new Error('DSH model selection component changed')
      source = source.replace(from, to)
    }
    fs.writeFileSync(file, source)
  }
  applyOpenSessionPatch(module, path.join(output, path.basename(module.clientPath)))
  applyRuntimeMetricsPatch(module, path.join(output, path.basename(module.clientPath)))
  applyWorkspacePaginationPatch(module, path.join(output, path.basename(module.clientPath)))
  applyConversationHistoryScrollPatch(module, path.join(output, path.basename(module.clientPath)))
  applyContextMenuAnchorPatch(module, path.join(output, path.basename(module.clientPath)))
  applySubagentPaginationPatch(module, path.join(output, path.basename(module.clientPath)))
  applySessionListBatchPatch(module, path.join(output, path.basename(module.clientPath)))
  applyWorkspaceBatchPatch(module, path.join(output, path.basename(module.clientPath)))
  applySubagentCountPatch(module, path.join(output, path.basename(module.clientPath)))
  applySubagentLiveStatePatch(module, path.join(output, path.basename(module.clientPath)))
  applySubagentMetaPatch(module, path.join(output, path.basename(module.clientPath)))
  applyManageGroupPatch(module, path.join(output, path.basename(module.clientPath)))
}

function patchBrandIdentity(file) {
  // Move aria-hidden from the whole brand identity to the mark only, so the
  // harness switcher button inside the name slot stays keyboard/AT reachable.
  const source = fs.readFileSync(file, 'utf8')
  const at = source.indexOf('brandIdentity,')
  if (at < 0) throw new Error('DSH sidebar brand segment changed')
  const end = at + 1200
  const slice = source.slice(at, end)
  if (/brandMark,[\s\S]{0,120}?aria-hidden/.test(slice)) return
  const withoutHidden = slice.replace(/"aria-hidden":\s*(?:true|"true"|`true`),\s*/, '')
  if (withoutHidden === slice) throw new Error('DSH sidebar brand aria anchor changed')
  const withMark = withoutHidden.replace('brandMark,', 'brandMark,"aria-hidden":`true`,')
  if (withMark === withoutHidden) throw new Error('DSH sidebar brand mark anchor changed')
  fs.writeFileSync(file, source.slice(0, at) + withMark + source.slice(end))
}

// Local first-party client plugins (plugins-src/<scope>/<name>) ride along
// with the pinned DSH module set: scanPackages/buildGraph pick them up like
// any other web client package, and a re-prepare keeps them instead of
// wiping plugins-lib back to the upstream set.
export function copyLocalPlugins(target) {
  const source = path.join(here, 'plugins-src')
  if (!fs.existsSync(source)) return
  for (const scope of fs.readdirSync(source, {withFileTypes: true})) {
    if (!scope.isDirectory() || scope.name.startsWith('.')) continue
    for (const nameDir of fs.readdirSync(path.join(source, scope.name), {withFileTypes: true})) {
      if (!nameDir.isDirectory()) continue
      const dir = path.join(source, scope.name, nameDir.name)
      const pkgFile = path.join(dir, 'package.json')
      if (!fs.existsSync(pkgFile)) continue
      let pkg
      try { pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) } catch { continue }
      if (!pkg.name || pkg.dsh?.client?.platform !== 'web') continue
      const destination = path.join(target, pkg.name.replaceAll('/', '__'))
      fs.cpSync(dir, destination, {recursive: true})
    }
  }
}

// Retained source patches applied to a fork checkout before scanning, so
// fork rebuilds stay reproducible from this repository alone.
const PATCH_SOURCES = [
  ['SidebarRoot.tsx', 'packages/client/ui-sidebar/src/client/SidebarRoot.tsx'],
]

export async function prepareAssets({forkSource, distSource} = {}) {
  // Refresh TSX-sourced @cmc/* bundles first so copyLocalPlugins below
  // ships built lib/client.js files, not stale ones.
  await buildCmcPlugins()
  const stage = fs.mkdtempSync(path.join(here, '.prepare-'))
  try {
    const cache = path.join(stage, 'packages')
    fs.mkdirSync(cache)
    const shell = distSource || path.join(await unpackPackage(cache, frontend), 'dist')
    let roots
    if (forkSource) {
      for (const [patch, target] of PATCH_SOURCES) {
        const from = path.join(here, 'patches', patch)
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(forkSource, target))
      }
      roots = ['packages', 'vendor', 'apps'].map(name => path.join(forkSource, name))
    } else {
      const names = Object.keys(lock.packages).filter(name => name !== frontend)
      for (let start = 0; start < names.length; start += 8) {
        const results = await Promise.allSettled(names.slice(start, start + 8).map(name => unpackPackage(cache, name)))
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
      }
      roots = [cache]
    }
    const modules = scanPackages(roots)
    if (!forkSource && modules.length !== Object.keys(lock.packages).length - 1) throw new Error('The DSH client module set is incomplete')
    if (!modules.some(({id}) => id === '@deepseek-ai/dsh-client-modules')) throw new Error('Missing DSH client module loader')
    const dist = path.join(stage, 'dist')
    fs.cpSync(shell, dist, {recursive: true})
    fs.accessSync(path.join(dist, 'index.html'))
    const clientModules = path.join(stage, 'plugins-lib')
    // @cmc/brand owns both single-owner sidebar slots, including fork builds.
    for (const module of modules) {
      if (module.id !== '@deepseek-ai/dsh-client-ui-brand-official') copyClient(module, clientModules)
    }
    copyLocalPlugins(clientModules)

    for (const name of ['dist', 'plugins-lib']) {
      const destination = path.join(here, name)
      fs.rmSync(destination, {recursive: true, force: true})
      fs.renameSync(path.join(stage, name), destination)
    }
    console.log(`Prepared DSH ${lock.version} with ${modules.length} client modules`)
  } finally {
    fs.rmSync(stage, {recursive: true, force: true})
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const value = name => {
    const index = process.argv.indexOf(name, 2)
    return index < 0 ? undefined : process.argv[index + 1]
  }
  await prepareAssets({forkSource: value('--fork-src'), distSource: value('--dist')})
}
