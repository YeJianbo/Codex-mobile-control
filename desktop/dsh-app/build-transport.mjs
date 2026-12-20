// Bundles gateway-adapter.ts into a classic script that installs
// window.__DSH_TRANSPORT__ before the DSH app entry runs.
import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {hasPreparedAssets, prepareAssets} from './prepare-assets.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
if (!hasPreparedAssets()) await prepareAssets()
await build({
  entryPoints: [path.join(here, 'gateway-adapter.ts')],
  bundle: true,
  outfile: path.join(here, 'gateway-transport.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
})
console.log('gateway-transport.js built')

// Keep every TSX-sourced @cmc/* plugin bundle in sync with its source.
const { buildCmcPlugins } = await import('./build-cmc-plugins.mjs')
await buildCmcPlugins()
