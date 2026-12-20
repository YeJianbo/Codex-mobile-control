// Bundles the desktop DSH chat renderer (desktop/chat/src) into
// desktop/chat/bundle.js + bundle.css. Upstream @deepseek-ai/* value imports
// are rewired to local presentational shims; no Cordis/Host runtime ships.
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const chatDir = path.join(root, 'chat')
const alias = (from, to) => ({
  name: 'dsh-alias-' + from,
  setup(b) {
    b.onResolve({ filter: new RegExp('^' + from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') },
      () => ({ path: path.join(chatDir, 'src', to) }))
  },
})

await build({
  entryPoints: [path.join(chatDir, 'src', 'main.tsx')],
  bundle: true,
  outdir: chatDir,
  entryNames: 'bundle',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [
    alias('@deepseek-ai/dsh-client-ui-primitives', 'primitives.tsx'),
    alias('@deepseek-ai/dsh-client-ui-slots', 'type-shims.ts'),
    alias('@deepseek-ai/dsh-api-session-controller/client', 'type-shims.ts'),
    alias('@deepseek-ai/dsh-client-ui-conversation/client', 'type-shims.ts'),
    alias('@deepseek-ai/dsh-client-store', 'type-shims.ts'),
    alias('@deepseek-ai/dsh-util-values', 'util-values.ts'),
    alias('@deepseek-ai/dsh-util-workspace-path', 'util-workspace-path.ts'),
  ],
})
fs.copyFileSync(path.join(chatDir, 'src', 'chat.css'), path.join(chatDir, 'chat.css'))
console.log(path.join(chatDir, 'bundle.js'))
console.log(path.join(chatDir, 'bundle.css'))
