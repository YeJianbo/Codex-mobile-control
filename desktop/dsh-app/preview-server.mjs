/**
 * Local preview server for the forked DSH web client.
 *
 * Serves the official @deepseek-ai/dsh-web-frontend dist shell, generates
 * the boot graph (__DSH_BOOT__) from the built client packages (the same
 * `dsh.client` declarations and bundle layout the host composition uses),
 * injects the upstream boot rows (queue facade, preloads, bootstrap bundle,
 * graph global) plus our gateway transport script, and serves plugin
 * bundles/assets under /plugins exactly like the host route. Enabled
 * native (external) plugins that also ship a server half get their
 * registered host routes extracted from the server code and forwarded
 * same-origin to the already-running native DSH host webServer (see
 * `nativePluginProxy` below): the preview server is the only thing the
 * renderer talks to, host discovery and any credentials stay server-side,
 * and only allowlisted plugin paths are ever proxied.
 *
 * Run standalone: node preview-server.mjs [--dist <dir>] [--fork-src <dir>] [--port 4173]
 * Electron passes the prepared dist and client-module roots directly.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const shortHash = (input) => crypto.createHash('sha1').update(input).digest('hex').slice(0, 12)
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

function pickExportString(value, depth = 0) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || depth > 3) return undefined
  // Web platform: a `browser` condition beats `default`/`node` entries (some
  // packages ship client.browser.js only behind `browser`); nested condition
  // objects resolve recursively in the same priority order.
  for (const key of ['browser', 'default', 'import', 'module', 'require']) {
    const nested = pickExportString(value[key], depth + 1)
    if (nested) return nested
  }
  return undefined
}

function clientExportOf(pkg) {
  return pickExportString(pkg?.exports?.['./client']) || pickExportString(pkg?.exports?.['./client.js'])
}

const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/

/**
 * The id a client bundle registers itself under (`__ModuleLoader__.load({id})`
 * in its head). The module loader requires the boot-graph row id to equal
 * this registration id or arrival fails with "loaded without registering".
 * Aliased installs (package.json name `@scope/pkg` installed as bare
 * `pkg`, bundle id `pkg`) therefore key the graph by the bundle id, not
 * the package name. Returns null when no literal id is found in the head.
 */
export function registrationIdOf(clientPath) {
  let fd
  try {
    fd = fs.openSync(clientPath, 'r')
    const buffer = Buffer.alloc(65536)
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0)
    const head = buffer.toString('utf8', 0, bytes)
    const match = head.match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*(['"])([^'"]+)\1/)
    if (!match) return null
    const id = match[2]
    return id.length <= 214 && BUNDLE_ID_RE.test(id) && !id.includes('..') ? id : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* already closed */ } }
  }
}

const stripYamlQuotes = (value) => value.replace(/^['"]|['"]$/g, '')

/**
 * Identifiers a DSH profile patch disables (`disabled: true` on a top-level
 * patch entry or an `insert:` child). Only entry-shaped lines at indent 0 / 4
 * are considered, so nested config lists (model rosters etc.) never match.
 * Values may be quoted or bare. An entry carrying only its cordis `id`
 * contributes that id — scanPackages maps it back through the package's own
 * bundle patch insert rows.
 */
export function parseDisabledPluginNames(patchText) {
  const names = []
  const lines = String(patchText || '').split(/\r?\n/)
  let segment = null
  const flush = () => {
    if (!segment) return
    const fieldIndent = ' '.repeat(segment.indent + 2)
    if (new RegExp(`^${fieldIndent}disabled:\\s*true\\s*$`, 'm').test(segment.text)) {
      const nameMatch = segment.text.match(new RegExp(`^${fieldIndent}name:\\s*(\\S+)`, 'm'))
      if (nameMatch) names.push(stripYamlQuotes(nameMatch[1]))
      else if (segment.idValue) names.push(segment.idValue)
    }
    segment = null
  }
  for (const line of lines) {
    const start = line.match(/^( {0}|\ {4})-\s+(id|insert):\s*(\S+)?/)
    if (start) {
      flush()
      segment = { indent: start[1].length, idValue: start[2] === 'id' && start[3] ? stripYamlQuotes(start[3]) : null, text: line + '\n' }
    } else if (segment) {
      segment.text += line + '\n'
    }
  }
  flush()
  return names
}

/**
 * (cordis id, package specifier) pairs from a package bundle patch's insert
 * rows — the mapping that ties a profile `disabled: true` cordis id to the
 * package (and client half) it switches off.
 */
function parseInsertPairs(patchText) {
  const pairs = []
  const lines = String(patchText || '').split(/\r?\n/)
  let segment = null
  const flush = () => {
    if (!segment) return
    const fieldIndent = ' '.repeat(segment.indent + 2)
    const nameMatch = segment.text.match(new RegExp(`^${fieldIndent}name:\\s*(\\S+)`, 'm'))
    if (nameMatch) pairs.push({ id: segment.idValue, name: stripYamlQuotes(nameMatch[1]) })
    segment = null
  }
  for (const line of lines) {
    const start = line.match(/^(\s*)-\s+id:\s*(\S+)/)
    if (start) {
      flush()
      segment = { indent: start[1].length, idValue: stripYamlQuotes(start[2]), text: line + '\n' }
    } else if (segment) {
      segment.text += line + '\n'
    }
  }
  flush()
  return pairs
}

function packageDisabledByPatch(dir, identifiers, disabledNames) {
  const patchFile = path.join(dir, 'cordis.patch.yml')
  try {
    if (!fs.existsSync(patchFile) || fs.statSync(patchFile).size > 262144) return false
    return parseInsertPairs(fs.readFileSync(patchFile, 'utf8'))
      .some((pair) => identifiers.includes(pair.name) && disabledNames.has(pair.id))
  } catch {
    return false
  }
}

const ROUTE_PATH_RE = /^\/[A-Za-z0-9][A-Za-z0-9._~%/-]*$/

function validRoutePath(value) {
  return typeof value === 'string' && value.length >= 2 && value.length <= 256
    && ROUTE_PATH_RE.test(value) && !value.includes('..') && !value.includes('//')
}

/** Server (node) entry of a package: exports['.'] preferring node conditions. */
export function serverEntryOf(pkg) {
  const pick = (value, depth = 0) => {
    if (typeof value === 'string') return value
    if (!value || typeof value !== 'object' || depth > 3) return undefined
    for (const key of ['node', 'default', 'import', 'require', 'module']) {
      const nested = pick(value[key], depth + 1)
      if (nested) return nested
    }
    return undefined
  }
  return pick(pkg?.exports?.['.'])
}

const ROUTE_SCAN_SKIP_DIRS = new Set(['node_modules', 'vendor', 'test', 'tests', '__tests__', 'fixtures', 'examples', '.git'])

/**
 * Routes a plugin's server half registers on the host webServer, extracted
 * from its server sources: `register({ kind: 'exact'|'prefix', path })`
 * calls with literal paths or with identifiers bound to a path literal
 * (`const BIND_STATE_PATH = '/qqbot/...'`, the shared client/host protocol
 * shape). The client bundle, maps, tests and vendored code are excluded;
 * scanning is byte- and file-count-capped. Returns deduped
 * `[{ kind, path }]` (exact before prefix, paths sorted) — the allowlist
 * the proxy forwards to the native host. Anything not extracted here is
 * never proxied.
 */
export function extractPluginRoutes(dir, { clientPath } = {}) {
  const files = []
  let totalBytes = 0
  const walk = (current) => {
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= 600 || totalBytes >= 16 * 1024 * 1024) return
      if (entry.name.startsWith('.')) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (!ROUTE_SCAN_SKIP_DIRS.has(entry.name)) walk(full)
        continue
      }
      if (!entry.isFile() || !/\.(?:js|mjs|cjs)$/.test(entry.name) || /\.test\./.test(entry.name)) continue
      if (clientPath && path.resolve(full) === path.resolve(clientPath)) continue
      let size
      try { size = fs.statSync(full).size } catch { continue }
      if (size > 4 * 1024 * 1024) continue
      totalBytes += size
      files.push(full)
    }
  }
  walk(dir)
  const constants = new Map()
  const texts = []
  for (const file of files) {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    texts.push(text)
    for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]/g)) {
      if (validRoutePath(match[2])) constants.set(match[1], match[2])
    }
  }
  const routes = new Map()
  for (const text of texts) {
    for (const call of text.matchAll(/\.register\(\s*\{([\s\S]{0,400}?)\}\s*\)/g)) {
      const block = call[1]
      const kindMatch = block.match(/kind:\s*['"](exact|prefix)['"]/)
      const pathMatch = block.match(/path:\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))/)
      if (!kindMatch || !pathMatch) continue
      const routePath = pathMatch[1] || constants.get(pathMatch[2] || '')
      if (!validRoutePath(routePath)) continue
      routes.set(`${kindMatch[1]}:${routePath}`, { kind: kindMatch[1], path: routePath })
    }
  }
  return [...routes.values()].sort((a, b) => (a.kind === b.kind ? (a.path < b.path ? -1 : 1) : (a.kind === 'exact' ? -1 : 1)))
}

/**
 * Scan roots for packages declaring dsh.client.platform === 'web' with a
 * built client bundle. `options.extraRoots` (plus `CMC_DSH_PLUGIN_DIRS`
 * from options.env / process.env, path-delimiter separated) are appended
 * after the builtin roots and marked `externalRoot` so dependency
 * pruning can tell user/community plugins apart from the pinned set.
 * Builtin roots win on duplicate ids (first-found).
 *
 * Each record is `{ id, name, dir, clientPath, decl, rootDir, externalRoot, routes }`
 * (`routes` = extracted server-half host routes, external packages only):
 * `id` is the boot-graph id — the bundle's own registration id when it
 * declares one literally, else the package name — and `name` is always the
 * package.json name, so aliased installs stay addressable by both.
 * `options.disabledNames` (profile-patch and user-settings disabled
 * entries) excludes an *external* package by name, bundle id, or
 * directory basename, plus the explicitly listed disableable builtins
 * (DISABLEABLE_BUILTIN_PACKAGE_NAMES); all other builtin (pinned)
 * packages are never disabled this way, so the loader bootstrap and
 * the shipped set stay loadable.
 * `options.onSkip`
 * receives `{ id, name, dir, externalRoot, reason }` for every excluded
 * web-client candidate so a missing bundle never fails silently.
 * Symlinked package dirs (pnpm layouts) are followed with a realpath
 * cycle guard; a root that is itself a package dir is accepted.
 */
/** Builtin (pinned) packages the user may disable via settings even
 * though the builtin set is otherwise exempt from disabledNames.
 * These are leaf packages with no external dependents; every other
 * builtin — loader bootstrap included — stays always loadable. */
export const DISABLEABLE_BUILTIN_PACKAGE_NAMES = new Set([
  '@deepseek-ai/dsh-client-hmr',
  '@deepseek-ai/dsh-client-product-analytics',
  '@deepseek-ai/dsh-client-ui-message-feedback',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-client-ui-trajectory',
]);

export function scanPackages(roots, options = {}) {
  const envSource = options.env ?? process.env;
  const envDirs = String(envSource?.CMC_DSH_PLUGIN_DIRS || '')
    .split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  const extraRoots = [...(options.extraRoots || []), ...envDirs];
  const disabledNames = new Set(options.disabledNames || []);
  const onSkip = typeof options.onSkip === 'function' ? options.onSkip : null;
  const found = []
  const seenIds = new Set()
  const seenNames = new Set()
  const visitedReal = new Set()
  const skip = (record) => { if (onSkip) { try { onSkip(record) } catch { /* observer must not break scanning */ } } };
  // Returns true when `dir` is a web-client package and scanning must not
  // descend into it (recorded, shadowed, disabled, or bundle missing).
  const recordPackage = (dir, rootDir, externalRoot) => {
    const pkgFile = path.join(dir, 'package.json')
    if (!fs.existsSync(pkgFile)) return false
    const pkg = readJson(pkgFile)
    const decl = pkg?.dsh?.client
    if (!pkg || !pkg.name || !decl || decl.platform !== 'web') return false
    const rel = clientExportOf(pkg)
    const clientPath = rel ? path.join(dir, rel) : undefined
    if (!clientPath || !fs.existsSync(clientPath)) {
      skip({ id: pkg.name, name: pkg.name, dir, externalRoot, reason: `dsh.client declared but client bundle is missing or unresolvable (${rel || 'no ./client export'})` })
      return true
    }
    const id = registrationIdOf(clientPath) || pkg.name
    const identifiers = [pkg.name, id, path.basename(dir)]
    // Disabling applies to external (user/native/cmc-dir) packages, plus
    // the explicitly listed disableable builtins: the rest of the pinned
    // builtin set — loader bootstrap included — must stay loadable no
    // matter what a settings toggle or patch entry names.
    const disableableBuiltin = !externalRoot
      && (DISABLEABLE_BUILTIN_PACKAGE_NAMES.has(pkg.name) || DISABLEABLE_BUILTIN_PACKAGE_NAMES.has(id))
    if ((externalRoot || disableableBuiltin) && (identifiers.some((value) => disabledNames.has(value))
      || (disabledNames.size > 0 && packageDisabledByPatch(dir, identifiers, disabledNames)))) {
      if (disableableBuiltin) {
        // Reserve the identity so a disabled builtin cannot be replaced
        // by an external same-name/same-id package later in the scan.
        seenIds.add(id)
        seenNames.add(pkg.name)
      }
      skip({ id, name: pkg.name, dir, externalRoot, reason: 'disabled (DSH profile patch or user plugin settings)' })
      return true
    }
    if (pkg.name === '@deepseek-ai/dsh-client-ui-plugin-recommendations') {
      skip({ id, name: pkg.name, dir, externalRoot, reason: 'plugin-recommendations depends on experimental generated remotes and stays out of the shipped web profile' })
      return true
    }
    if (seenIds.has(id) || seenNames.has(pkg.name)) {
      skip({ id, name: pkg.name, dir, externalRoot, reason: 'duplicate package id/name — first found (builtin roots first) wins' })
      return true
    }
    seenIds.add(id)
    seenNames.add(pkg.name)
    // Server-half routes are extracted only for external (user/native)
    // packages: builtin copies ship client code only, and CMC plugins talk
    // to the gateway bridge, never to host HTTP routes.
    let routes = []
    if (externalRoot) {
      const serverEntry = serverEntryOf(pkg)
      if (serverEntry && fs.existsSync(path.join(dir, serverEntry))) {
        try { routes = extractPluginRoutes(dir, { clientPath }) } catch { routes = [] }
      }
    }
    found.push({ id, name: pkg.name, dir, clientPath, decl, rootDir, externalRoot, routes })
    return true
  }
  const isDirectoryEntry = (entry, fullPath) => {
    if (entry.isDirectory()) return true
    if (!entry.isSymbolicLink()) return false
    try { return fs.statSync(fullPath).isDirectory() } catch { return false }
  }
  const visit = (dir, depth, rootDir, externalRoot) => {
    if (depth > 3) return
    // Fall back to the raw path when realpath is unavailable (e.g. virtual
    // ASAR dirs in packaged builds): the cycle guard degrades to a plain
    // visited set instead of dropping the whole root.
    let real = dir
    try { real = fs.realpathSync(dir) } catch { /* keep raw path */ }
    if (visitedReal.has(real)) return
    visitedReal.add(real)
    if (recordPackage(dir, rootDir, externalRoot)) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      // The host composition loads a profile-filtered entry set; experimental
      // packages (and the plugin-recommendations UI that depends on their
      // generated remotes) are not part of the shipped web profile and their
      // unresolved optional imports would poison loader.await() for the
      // whole boot. They stay out of the fork preview graph.
      if (entry.name === 'experimental') continue
      const subdir = path.join(dir, entry.name)
      if (!isDirectoryEntry(entry, subdir)) continue
      if (recordPackage(subdir, rootDir, externalRoot)) continue
      visit(subdir, depth + 1, rootDir, externalRoot)
    }
  }
  for (const root of roots) visit(root, 0, root, false)
  for (const root of extraRoots) visit(root, 0, root, true)
  return found
}

/** Modules the DSH module loader / host bootstrap always provides, so a plugin external naming one is never "missing". */
export const PROVIDED_EXTERNALS = new Set([
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/dsh-client-modules',
]);

/**
 * Dependency completeness gate for external (user/cmc) plugins, run
 * before buildGraph: an external plugin whose declared `external` is
 * satisfied by neither a scanned package nor a host-provided module is
 * removed with a readable warning, cascading to plugins that depended
 * on it — a missing optional import must never poison loader.await()
 * and black-screen the whole boot. Builtin (non-external) packages are
 * never pruned; the pinned upstream set ships as one consistent whole.
 */
export function pruneUnsatisfiablePlugins(packages, options = {}) {
  const provided = options.provided || PROVIDED_EXTERNALS;
  const satisfiedBy = (external, ids) => {
    const stripped = stripClientSuffix(external);
    return provided.has(external) || provided.has(stripped) || ids.has(external) || ids.has(stripped);
  };
  let kept = [...packages];
  const warnings = [];
  for (let round = 0; round < 32; round++) {
    // Both the graph id (bundle registration id) and the package.json name
    // satisfy an external: aliased installs are referenced by either.
    const ids = new Set();
    for (const p of kept) { ids.add(p.id); if (p.name) ids.add(p.name); }
    const satisfiable = kept.filter((p) => !p.externalRoot
      || (p.decl?.external || []).every((ext) => satisfiedBy(ext, ids)));
    if (satisfiable.length === kept.length) break;
    for (const removed of kept.filter((p) => !satisfiable.includes(p))) {
      const missing = (removed.decl?.external || []).find((ext) => !satisfiedBy(ext, ids));
      warnings.push({ id: removed.id, external: missing || '', reason: `external dependency missing: ${missing || '(unknown)'} — plugin excluded from boot graph` });
    }
    kept = satisfiable;
  }
  return { packages: kept, warnings };
}

function revOf(file) {
  const stat = fs.statSync(file)
  return shortHash(`${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`)
}
const stripClientSuffix = (spec) => spec.endsWith('/client') ? spec.slice(0, -'/client'.length) : spec

/** Compose the WebBootGraph the same way the host does (entries topo-ordered by external edges). */
export function buildGraph(packages) {
  const rows = new Map()
  for (const p of packages) {
    const rev = revOf(p.clientPath)
    rows.set(p.id, {
      id: p.id,
      url: `plugins/??${p.id}/client.js&rev=${rev}`,
      rev,
      inject: p.decl.inject || [],
      external: p.decl.external || [],
      immediately: p.decl.immediately === true,
    })
  }
  const byName = new Map()
  for (const p of packages) { if (p.name && p.name !== p.id) byName.set(p.name, rows.get(p.id)) }
  const ordered = []
  const placed = new Set()
  const visit = (row, stack) => {
    if (placed.has(row.id)) return
    if (stack.includes(row.id)) throw new Error(`preview: module graph cycle through ${row.id}`)
    stack.push(row.id)
    for (const name of row.external || []) {
      const dep = rows.get(name) || rows.get(stripClientSuffix(name)) || byName.get(name) || byName.get(stripClientSuffix(name))
      if (dep && dep.id !== row.id) visit(dep, stack)
    }
    stack.pop()
    placed.add(row.id)
    ordered.push(row)
  }
  for (const row of rows.values()) visit(row, [])
  const entryOf = (id) => rows.get(id)
  const bootstrapId = '@deepseek-ai/dsh-client-modules'
  const bootstrap = entryOf(bootstrapId) ? [entryOf(bootstrapId)] : []
  const bootstrapIds = new Set(bootstrap.map(e => e.id))
  const batches = []
  for (const entry of bootstrap) batches.push({ phase: 'bootstrap', url: entry.url, rev: entry.rev, entries: [entry.id] })
  for (const entry of ordered) {
    if (bootstrapIds.has(entry.id)) continue
    batches.push({ phase: 'application', url: entry.url, rev: entry.rev, entries: [entry.id] })
  }
  const graphRev = shortHash(ordered.map(e => e.rev).join(','))
  return {
    rev: graphRev,
    release: { version: '0.2.2-rc.1', commit: 'fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159' },
    entries: ordered,
    batches,
  }
}

const QUEUE_SCRIPT = `window.__ModuleLoader__={
  mode:"queue",
  pendingQueue:[],
  load(registration){this.pendingQueue.push(registration)},
  create(options){
    if(this.mode!=="queue")throw new Error("client-modules: window.__ModuleLoader__.create called after module-system boot")
    const index=this.pendingQueue.findIndex(registration=>registration.id==="@@CLIENT_MODULES_ID@@")
    const registration=this.pendingQueue[index]
    if(registration===undefined)throw new Error("client-modules: HTML did not preload @@CLIENT_MODULES_ID@@/client.js")
    this.pendingQueue.splice(index,1)
    const exports=registration.factory(specifier=>{
      throw new Error('client-modules: @@CLIENT_MODULES_ID@@/client.js requested external "'+specifier+'" before the module system existed')
    })
    if(typeof exports!=="object"||exports===null||typeof exports.createClientModuleSystem!=="function"||typeof exports.apply!=="function"){
      throw new Error("client-modules: @@CLIENT_MODULES_ID@@/client.js did not export the bootstrap module face")
    }
    return exports.createClientModuleSystem(this,{id:registration.id,exports},options)
  }
}`.replaceAll('@@CLIENT_MODULES_ID@@', '@deepseek-ai/dsh-client-modules')

function renderInjections(graph) {
  const rows = []
  rows.push(`<script>${QUEUE_SCRIPT}</script>`)
  rows.push(`<script src="./gateway-transport.js"></script>`)
  for (const batch of graph.batches.filter(b => b.phase === 'application')) {
    rows.push(`<link rel="preload" as="script" href="./${batch.url}">`)
  }
  for (const batch of graph.batches.filter(b => b.phase === 'bootstrap')) {
    rows.push(`<script src="./${batch.url}"></script>`)
  }
  rows.push(`<script>window.__DSH_BOOT__=${JSON.stringify(graph)}</script>`)
  return rows.join('\n')
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' }
const stripMapTrailer = (text) => text.replace(/(?:\r?\n)?\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/, '\n')

function containedFile(root, name) {
  const inside = (parent, child) => {
    const relative = path.relative(parent, child)
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  const target = path.resolve(root, name)
  if (!inside(root, target)) return null
  try {
    const real = fs.realpathSync(target)
    return inside(fs.realpathSync(root), real) ? real : null
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

export function startPreviewServer({ distDir, roots = [], transportPath, port = 0, pluginRoots = [], disabledNames = [], baseDisabledNames = [], env, onWarning, nativePluginProxy, workspaceImage } = {}) {
  const host = '127.0.0.1'
  const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
  const warn = (warning) => {
    console.warn(`[dsh-plugins] excluded ${warning.id}: ${warning.reason}`);
    if (typeof onWarning === 'function') { try { onWarning(warning); } catch { /* observer must not break boot */ } }
  };
  // Mutable boot state so refresh() can hot-rescan plugin roots and swap
  // the graph/index/byId atomically for subsequent requests.
  let packages = [];
  let graph;
  let byId = new Map();
  let servedIndex = '';
  let pluginWarnings = [];
  let pluginRoutes = [];
  // Two disabled layers: the base set (upstream profile-patch disables) is
  // preserved for the server's lifetime — refresh() can never re-enable
  // those — while the user set (settings toggles) is replaced wholesale by
  // refresh({disabledNames}), so a user-disabled external plugin can be
  // re-enabled by dropping it from that list.
  const validDisabledNames = (values) => new Set((Array.isArray(values) ? values : []).filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 214))
  const baseDisabled = validDisabledNames(baseDisabledNames)
  let userDisabled = validDisabledNames(disabledNames)
  const rebuild = () => {
    const scanned = scanPackages(roots, {
      extraRoots: pluginRoots,
      env,
      disabledNames: [...new Set([...baseDisabled, ...userDisabled])],
      // Scan-level exclusions (missing bundle, profile-disabled, duplicate
      // shadow) ride the same warning channel as dependency pruning so the
      // shell log shows exactly which installed plugin did not load, why.
      onSkip: (record) => warn(record),
    });
    if (!scanned.some(p => p.id === '@deepseek-ai/dsh-client-modules')) throw new Error('DSH client assets are missing; prepare the desktop assets first')
    const pruned = pruneUnsatisfiablePlugins(scanned);
    const nextGraph = buildGraph(pruned.packages);
    const injections = renderInjections(nextGraph)
    const nextIndex = indexHtml.includes('</head>')
      ? indexHtml.replace('</head>', `${injections}\n</head>`)
      : injections + indexHtml
    packages = pruned.packages;
    pluginWarnings = pruned.warnings;
    graph = nextGraph;
    byId = new Map(packages.map(p => [p.id, p]));
    servedIndex = nextIndex;
    pluginRoutes = packages.flatMap(p => (p.routes || []).map(route => ({ id: p.id, kind: route.kind, path: route.path })));
    for (const warning of pluginWarnings) warn(warning);
    return { graph, packages: packages.map(p => p.id), warnings: pluginWarnings, pluginRoutes };
  };
  rebuild();

  const sendFile = async (res, file, type) => {
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return }
    // Electron can read virtual ASAR paths with readFile; createReadStream
    // needs an extracted file and fails for these packed assets on Windows.
    const bytes = await fs.promises.readFile(file)
    res.writeHead(200, { 'Content-Type': type || MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'public, max-age=31536000, immutable' })
    res.end(bytes)
  }

  // --- Native plugin server-half forwarding -------------------------------
  // Same-origin relay to the already-running native DSH host webServer for
  // allowlisted routes of enabled external plugins only. The target list
  // comes from the host-side resolver (bridge endpoint discovery in the
  // main process); nothing here spawns a host, and no credential of ours
  // is ever added — the bridge Bearer token is scoped to /cmc/dsh and must
  // never reach plugin routes or the renderer. Browser markers (Origin,
  // Referer, Sec-Fetch-*, Cookie, Authorization) are stripped, mirroring
  // the upstream desktop shell relay, so host-side loopback trust checks
  // evaluate this shell's own relayed requests; plugin /api fences that
  // require browser-auth still answer their real rejection, relayed
  // verbatim. Failures are explicit JSON errors, never fabricated success.
  const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
  const MAX_PROXY_REQUEST_BYTES = 2 * 1024 * 1024
  const MAX_PROXY_RESPONSE_BYTES = 16 * 1024 * 1024
  const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1'])
  const matchPluginRoute = (pathname) => {
    // The bridge surface is never proxied, even if a package registers it,
    // and plugin routes never shadow the shell's own static surfaces.
    if (pathname === '/cmc/dsh' || pathname.startsWith('/cmc/')) return null
    if (pathname === '/plugins' || pathname.startsWith('/plugins/') || pathname === '/gateway-transport.js' || pathname === '/') return null
    let prefixMatch = null
    for (const route of pluginRoutes) {
      if (route.path === '/cmc/dsh' || route.path.startsWith('/cmc/')) continue
      if (route.kind === 'exact' && route.path === pathname) return route
      if (route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(route.path + '/'))) {
        if (!prefixMatch || route.path.length > prefixMatch.path.length) prefixMatch = route
      }
    }
    return prefixMatch
  }
  const sendProxyJson = (response, status, value) => {
    const body = JSON.stringify(value)
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) })
    response.end(body)
  }
  const readRequestBody = (request) => new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    request.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_PROXY_REQUEST_BYTES) { reject(Object.assign(new Error('request body too large'), { code: 'native-plugin/body-too-large' })); request.destroy(); return }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
  const validProxyTarget = (value) => {
    try {
      const url = new URL(String(value || ''))
      const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      if (url.protocol !== 'http:' || !LOOPBACK_HOSTNAMES.has(hostname) || !url.port) return null
      return { origin: url.origin, authority: url.host, hostname, port: Number(url.port) }
    } catch { return null }
  }
  const requestUpstream = (target, { method, path, headers, body }) => new Promise((resolve, reject) => {
    const upstream = http.request({ hostname: target.hostname, port: target.port, method, path, headers }, (res) => resolve({ status: res.statusCode, headers: res.headers, stream: res, request: upstream }))
    upstream.setTimeout(15000, () => upstream.destroy(Object.assign(new Error('host response timeout'), { code: 'native-plugin/host-timeout' })))
    upstream.on('error', reject)
    if (body && body.length) upstream.write(body)
    upstream.end()
  })
  const handlePluginProxy = async (request, response, authority) => {
    if (!PROXY_METHODS.has(request.method)) {
      sendProxyJson(response, 405, { error: 'method not allowed', code: 'native-plugin/method' })
      return
    }
    const sameOrigin = request.headers.origin === `http://${authority}` || request.headers['sec-fetch-site'] === 'same-origin'
    if (!sameOrigin) {
      sendProxyJson(response, 403, { error: 'forbidden native plugin proxy origin', code: 'native-plugin/forbidden-origin' })
      return
    }
    if (!nativePluginProxy || typeof nativePluginProxy.resolveTargets !== 'function') {
      sendProxyJson(response, 503, { error: '原生插件服务端转发未配置', code: 'native-plugin/proxy-unavailable' })
      return
    }
    let body
    try { body = await readRequestBody(request) }
    catch (error) {
      if (error?.code === 'native-plugin/body-too-large') sendProxyJson(response, 413, { error: 'request body too large', code: 'native-plugin/body-too-large' })
      else sendProxyJson(response, 400, { error: 'request body unreadable', code: 'native-plugin/bad-body' })
      return
    }
    let targets = []
    try { targets = (await nativePluginProxy.resolveTargets()) || [] } catch { targets = [] }
    const validTargets = []
    for (const value of targets) {
      const target = validProxyTarget(value)
      if (target && !validTargets.some((seen) => seen.origin === target.origin)) validTargets.push(target)
      if (validTargets.length >= 3) break
    }
    if (!validTargets.length) {
      sendProxyJson(response, 503, { error: '原生 DSH 宿主未运行：请先打开 DeepSeek Harness，或在左上角选择 DeepSeek Harness 进入原生模式', code: 'native-plugin/host-unavailable' })
      return
    }
    const headers = { host: '' }
    for (const name of ['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range']) {
      if (request.headers[name] !== undefined) headers[name] = request.headers[name]
    }
    if (body.length || ['POST', 'PUT', 'PATCH'].includes(request.method)) headers['content-length'] = String(body.length)
    let lastError = null
    for (let index = 0; index < validTargets.length; index++) {
      const target = validTargets[index]
      headers.host = target.authority
      let upstream
      try {
        upstream = await requestUpstream(target, { method: request.method, path: request.url, headers, body })
      } catch (error) {
        lastError = error
        continue
      }
      const contentType = String(upstream.headers['content-type'] || '')
      const isEventStream = contentType.includes('text/event-stream')
      if (upstream.status === 404 && index < validTargets.length - 1 && !isEventStream) {
        // Route not registered on this host: the request was not handled
        // there, so trying the next live host is safe for every method.
        upstream.stream.resume()
        upstream.request.destroy()
        continue
      }
      const responseHeaders = {}
      for (const name of ['content-type', 'content-length', 'cache-control', 'etag', 'last-modified', 'expires', 'content-disposition', 'location', 'www-authenticate']) {
        if (upstream.headers[name] !== undefined) responseHeaders[name] = upstream.headers[name]
      }
      response.writeHead(upstream.status, responseHeaders)
      let received = 0
      let overflow = false
      upstream.stream.on('data', (chunk) => {
        if (isEventStream) return
        received += chunk.length
        if (received > MAX_PROXY_RESPONSE_BYTES && !overflow) {
          overflow = true
          console.warn(`[dsh-plugins] native plugin proxy response too large for ${request.url}; aborting`)
          upstream.request.destroy()
          response.destroy()
        }
      })
      upstream.stream.on('error', () => { if (!response.writableEnded) response.destroy() })
      response.on('close', () => { upstream.request.destroy() })
      upstream.stream.pipe(response)
      return
    }
    sendProxyJson(response, 502, { error: `原生插件宿主连接失败：${lastError?.message || lastError}`, code: 'native-plugin/host-unreachable' })
  }

  const server = http.createServer(async (request, response) => {
    try {
      const authority = `${host}:${server.address().port}`
      if (request.headers.host !== authority || !request.url?.startsWith('/')) {
        response.writeHead(400); response.end('bad request'); return
      }
      const url = new URL(request.url, `http://${authority}`)
      if (url.host !== authority) { response.writeHead(400); response.end('bad request'); return }
      const pathname = decodeURIComponent(url.pathname)
      if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(part => part === '..')) {
        response.writeHead(400); response.end('bad request'); return
      }
      response.setHeader('X-Frame-Options', 'DENY')
      response.setHeader('X-Content-Type-Options', 'nosniff')
      if (matchPluginRoute(pathname)) { await handlePluginProxy(request, response, authority); return }
      if (request.method !== 'GET') {
        response.writeHead(400); response.end('bad request'); return
      }
      if (pathname === '/api/file' && workspaceImage) {
        if (!workspaceImage.key || request.headers['x-cmc-image-key'] !== workspaceImage.key || request.headers['sec-fetch-site'] !== 'same-origin') {
          response.writeHead(403); response.end(); return
        }
        const target = url.searchParams.get('path') || ''
        const ext = /\.(png|jpe?g|webp|gif|avif|bmp|ico)$/i.exec(target)?.[1].toLowerCase()
        if (!ext) { response.writeHead(415); response.end(); return }
        const result = await workspaceImage.read(target)
        if (result.kind !== 'image' || !result.data) { response.writeHead(404); response.end(); return }
        const mime = ext === 'jpg' ? 'jpeg' : ext === 'ico' ? 'x-icon' : ext
        response.writeHead(200, { 'Content-Type': 'image/' + mime, 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' })
        response.end(result.data)
        return
      }
      if (pathname === '/gateway-transport.js') { await sendFile(response, transportPath, 'text/javascript; charset=utf-8'); return }
      if (pathname.startsWith('/plugins/')) {
        const rest = pathname.slice('/plugins/'.length)
        if (rest === '' && url.search.startsWith('??')) {
          const resources = url.search.slice(2).split('&rev=')[0].split(',').filter(Boolean)
          const parts = []
          for (const resource of resources) {
            const id = resource.replace(/\/client\.js(\.map)?$/, '')
            const record = byId.get(id)
            if (!record) { response.writeHead(404); response.end(`unknown plugin ${id}`); return }
            const isMap = resource.endsWith('.map')
            const file = isMap ? `${record.clientPath}.map` : record.clientPath
            if (!fs.existsSync(file)) { response.writeHead(404); response.end(`missing bundle ${id}`); return }
            parts.push(isMap ? fs.readFileSync(file, 'utf8') : stripMapTrailer(fs.readFileSync(file, 'utf8')))
          }
          const body = parts.join('\n;\n')
          response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=31536000, immutable' })
          response.end(body)
          return
        }
        // /plugins/<pkg>/client.js, /plugins/<pkg>/client.<chunk>.js, /plugins/<pkg>/assets/<path>
        const match = pathname.match(/^\/plugins\/((?:@[^/]+\/[^/]+)|[^@/][^/]*)\/(.*)$/)
        if (match) {
          const [, id, tail] = match
          const record = byId.get(id)
          if (!record) { response.writeHead(404); response.end(`unknown plugin ${id}`); return }
          if (tail === 'client.js' || tail === 'client.js.map') { await sendFile(response, tail.endsWith('.map') ? `${record.clientPath}.map` : record.clientPath); return }
          if (/^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js(\.map)?$/.test(tail)) { await sendFile(response, path.join(path.dirname(record.clientPath), tail)); return }
          if (tail.startsWith('assets/')) {
            // Toolchain-built bundles keep assets beside the client entry;
            // hand-written packages keep them at the package root. Both
            // layouts stay inside their own contained roots.
            const assetRel = tail.slice('assets/'.length)
            const file = containedFile(path.join(path.dirname(record.clientPath), 'assets'), assetRel)
              || containedFile(path.join(record.dir, 'assets'), assetRel)
            await sendFile(response, file); return
          }
        }
        response.writeHead(404); response.end('not found'); return
      }
      const clean = pathname === '/' ? '/index.html' : pathname
      const file = containedFile(distDir, '.' + clean)
      const stat = file ? fs.statSync(file) : null
      if (stat?.isFile()) {
        if (clean === '/index.html') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
          response.end(servedIndex)
          return
        }
        await sendFile(response, file)
        return
      }
      // SPA fallback: navigation requests get the injected index.
      if ((request.headers.accept || '').includes('text/html')) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
        response.end(servedIndex)
        return
      }
      response.writeHead(404); response.end('not found')
    } catch (error) {
      response.writeHead(error instanceof URIError ? 400 : 500, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(error instanceof URIError ? 'bad request' : 'asset unavailable')
    }
  })
  let result;
  // Signatures matter: callers probe `refresh.length` before passing
  // options, so this stays a one-parameter function (no default value).
  const refresh = (options) => {
    const previousUserDisabled = userDisabled;
    if (options && Array.isArray(options.disabledNames)) {
      userDisabled = validDisabledNames(options.disabledNames);
    }
    try {
      // Getters on the result object expose the rebuilt closure state.
      return rebuild();
    } catch (error) {
      // A failed rescan keeps serving the previous boot graph, and the
      // user-disabled set reverts to match what is actually served.
      userDisabled = previousUserDisabled;
      return { graph, packages: packages.map(p => p.id), warnings: pluginWarnings, error: String(error?.message || error) };
    }
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const actual = server.address().port
      result = {
        server,
        port: actual,
        url: `http://${host}:${actual}/`,
        get graph() { return graph; },
        get packages() { return packages.map(p => p.id); },
        get pluginWarnings() { return pluginWarnings; },
        get pluginRoutes() { return pluginRoutes; },
        get disableableBuiltinIds() { return [...DISABLEABLE_BUILTIN_PACKAGE_NAMES]; },
        refresh,
        close: () => new Promise(done => server.close(done)),
      };
      resolve(result);
    })
  })
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const args = process.argv.slice(2)
  const valueOf = (flag, fallback) => {
    const at = args.indexOf(flag)
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback
  }
  const here = path.dirname(fileURLToPath(import.meta.url))
  const distDir = valueOf('--dist', path.join(here, 'dist'))
  const forkSrc = valueOf('--fork-src')
  const roots = forkSrc
    ? ['packages', 'vendor', 'apps'].map(name => path.join(forkSrc, name))
    : [path.join(here, 'plugins-lib')]
  const started = await startPreviewServer({
    distDir,
    roots,
    transportPath: path.join(here, 'gateway-transport.js'),
    port: Number(valueOf('--port', '4173')),
  })
  console.log(`DSH preview (CMC gateway transport) at ${started.url} — ${started.packages.length} client packages`)
}
