// Builds every @cmc/* DSH sidebar plugin that ships a TSX source
// (plugins-src/@cmc/<name>/src/client.tsx) into its ModuleLoader bundle
// (plugins-src/@cmc/<name>/lib/client.js): esbuild bundles the TSX with
// react / react-jsx-runtime / react-dom external (the DSH module loader
// supplies them through the factory require, including react-dom for portals)
// and the CJS output is wrapped in the same
// window.__ModuleLoader__.load({id, factory}) shape the hand-written
// @cmc/activity bundle ships. Plugins without a
// src/client.tsx keep their hand-written lib bundle untouched.
// prepare-assets calls buildCmcPlugins() before copying local plugins, and
// build-transport.mjs calls it as well so `npm run build:dsh` always
// refreshes the bundles from source.
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.join(here, 'plugins-src', '@cmc')

function workflowOptions() {
  const ui = path.resolve(here, '../../components/local-console/ui')
  const vendor = path.join(ui, 'vendor/zcode-workflow')
  const bridge = path.join(ui, 'workflow-zcode')
  const read = file => fs.readFileSync(path.join(ui, file), 'utf8')
  return {
    charset: 'utf8',
    alias: {
      '@/i18n/IntlProvider.js': path.join(bridge, 'intl.tsx'),
      '@/lib/zcodeSessionProjection.js': path.join(bridge, 'session-projection.ts'),
      '@/v4/composer/modelTriggerDisplay.js': path.join(bridge, 'model-trigger.ts'),
      '@zcode/shared/zcode-protocol-v4': path.join(bridge, 'shared-protocol.ts'),
      '@/components': path.join(vendor, 'components'),
      '@/app-shell': path.join(vendor, 'app-shell'),
      '@/chat-input-toolbar': path.join(vendor, 'chat-input-toolbar'),
    },
    define: { __ZCODE_WORKFLOW_CSS__: JSON.stringify(read('workflow-zcode.css')) },
    banner: { js: '/*! ZCode workflow UI, zai-org/ZCode 82a618d, Apache-2.0\n' + read('vendor/zcode-workflow/LICENSE') + '\n*/' },
  }
}

function pluginHeader(id, name) {
  return [
    `// ${id} — built from plugins-src/@cmc/${name}/src/client.tsx by`,
    '// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.',
    'window.__ModuleLoader__.load({',
    `\tid: ${JSON.stringify(id)},`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
  ].join('\n')
}
const footer = '\n\t\treturn module.exports;\n\t}\n});\n'

/** @cmc/* directories that ship a TSX entry, sorted for stable builds. */
export function listCmcTsxPlugins() {
  let names = []
  try { names = fs.readdirSync(srcRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) } catch { return [] }
  return names
    .filter((name) => fs.existsSync(path.join(srcRoot, name, 'src', 'client.tsx')))
    .sort()
}

function pluginId(name) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(srcRoot, name, 'package.json'), 'utf8'))
    if (typeof pkg?.name === 'string' && pkg.name.startsWith('@cmc/')) return pkg.name
  } catch { /* fall through */ }
  return `@cmc/${name}`
}

export async function buildCmcPlugin(name) {
  const entry = path.join(srcRoot, name, 'src', 'client.tsx')
  if (!fs.existsSync(entry)) throw new Error(`@cmc/${name} has no src/client.tsx to build`)
  const id = pluginId(name)
  const options = name === 'workflow-studio' ? workflowOptions() : {}
  const result = await build({
    ...options,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives/client'],
    define: { ...options.define, 'process.env.NODE_ENV': '"production"' },
    // 固定工作目录：产物里的源路径注释不随调用方 cwd 漂移，副本比对才稳定。
    absWorkingDir: here,
  })
  const body = result.outputFiles[0].text
  const out = path.join(srcRoot, name, 'lib', 'client.js')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  // esbuild's CJS helpers reference a free `require` for externals; inside
  // the factory that resolves to the factory's require parameter.
  const rendered = pluginHeader(id, name) + '\n' + body + footer
  // Skip identical rewrites: adapter test suites rebuild bundles in their
  // before-hooks while plugin suites read/copy them in parallel processes;
  // rewriting the same bytes would race those readers for no benefit.
  let existing = ''
  try { existing = fs.readFileSync(out, 'utf8') } catch { existing = '' }
  if (existing !== rendered) fs.writeFileSync(out, rendered)
  // A normal transport build can reuse a prepared upstream tree. Keep its
  // local entrypoints in sync without re-downloading or patching upstream.
  const installed = path.join(here, 'plugins-lib', id.replaceAll('/', '__'), 'lib', 'client.js')
  if (fs.existsSync(installed) && fs.readFileSync(installed, 'utf8') !== rendered) fs.writeFileSync(installed, rendered)
  console.log(`${id} client.js built`)
  return out
}

/** Build all TSX-sourced @cmc plugins (or one named plugin when given). */
export async function buildCmcPlugins(onlyName) {
  const names = onlyName ? [onlyName] : listCmcTsxPlugins()
  const built = []
  for (const name of names) built.push(await buildCmcPlugin(name))
  return built
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildCmcPlugins(process.argv[2] || undefined)
}
