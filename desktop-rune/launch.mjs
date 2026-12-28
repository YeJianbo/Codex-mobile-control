import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gateway } from './gateway.mjs'
import { serve } from './opencode.mjs'
import { harnesses } from './scope.mjs'

const root = import.meta.dirname

export async function findOfficialDesktop(executable) {
  const bundle = path.join(root, 'dist', 'official')
  const candidates = executable ? [path.resolve(executable)] : [
    path.join(bundle, 'app', 'opencode-desktop.exe'),
  ]
  for (const candidate of candidates) {
    const file = await stat(candidate).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    if (file?.isFile()) return candidate
  }
  const error = new Error(executable ? '找不到指定的 OpenCode 桌面程序' : '找不到官方 OpenCode Desktop，请用 --desktop 指定官方程序的路径')
  error.statusCode = 503
  throw error
}

async function launch({ harness = 'codex', thread, desktop }) {
  if (!harnesses.has(harness)) throw new Error('助手不存在')
  const executable = await findOfficialDesktop(desktop)
  const profile = path.join(root, 'dist', 'profile', harness)
  // The Windows preview engine binds its AF_UNIX socket under GetTempPath
  // when the cache path is too long. Use a short, writable per-profile path.
  const temp = path.join(root, 'dist', 'tmp', harness)
  if (process.platform === 'win32') await mkdir(temp, { recursive: true })
  const api = gateway(harness)
  const bridge = await serve(api, thread, { desktop: executable })
  try {
    const args = [
      '--server', bridge.url, '--no-local-server', '--plugin-dir', path.join(root, 'plugins'),
      '--app-id=cmc.opencode.' + harness,
    ]
    if (bridge.selected) args.push('--session', bridge.selected)
    const child = spawn(executable, args, {
      windowsHide: false, stdio: 'ignore',
      env: {
        ...process.env,
        OPENCODE_SERVER_PASSWORD: bridge.password,
        RUNE_DIRS_ROOT: path.join(profile, 'desktop-stock'),
        ...(process.platform === 'win32' ? { TMP: temp, TEMP: temp } : {}),
      },
    })
    const [code] = await once(child, 'exit')
    if (code) throw new Error(`OpenCode Desktop 退出，代码 ${code}`)
  } finally {
    bridge.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { harness: { type: 'string' }, thread: { type: 'string' }, desktop: { type: 'string' } } })
    await launch(values)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
