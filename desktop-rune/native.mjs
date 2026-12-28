import { Transform } from 'node:stream'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import { createInterface } from 'node:readline'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

// Same lease as packages/cli/src/services/standalone.ts. Closing stdin also
// stops this server if the launcher exits without running its cleanup hook.
export function nativeService(harness, cli = path.join(import.meta.dirname, 'dist', 'native', 'opencode.exe'), collaboration) {
  const password = randomBytes(32).toString('base64url')
  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  let started, closed
  return {
    password, auth,
    ensure() {
      if (closed) throw new Error('OpenCode 窗口已关闭')
      return started ??= startNative(harness, cli, password, auth, collaboration?.()).catch(error => {
        started = undefined
        throw error
      })
    },
    close() {
      closed = true
      void started?.then(native => native.close(), () => {})
    },
  }
}

async function startNative(harness, cli, password, auth, collaboration) {
  const inline = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}')
  const direct = harness === 'opencode'
  const plugins = [...(inline.plugins ?? [])]
  if (!direct) plugins.push({ package: path.join(import.meta.dirname, 'provider'), options: { harness } })
  else if (collaboration) plugins.push({ package: path.join(import.meta.dirname, 'native-tools'), options: collaboration })
  const profile = path.join(import.meta.dirname, 'dist', 'profile', harness)
  await mkdir(profile, { recursive: true })
  const child = spawn(cli, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
    env: {
      ...process.env, OPENCODE_PASSWORD: password,
      ...(!direct && {
        XDG_DATA_HOME: path.join(profile, 'data'), XDG_STATE_HOME: path.join(profile, 'state'),
        XDG_CACHE_HOME: path.join(profile, 'cache'), XDG_CONFIG_HOME: path.join(profile, 'config'),
      }),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...inline, plugins }),
    }, windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const close = () => {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 3000)
    kill.unref()
    child.once('exit', () => clearTimeout(kill))
  }
  try {
    const out = createInterface({ input: child.stdout })
    const timeout = AbortSignal.timeout(20000)
    const line = await Promise.race([
      once(out, 'line', { signal: timeout }).then(([s]) => s),
      once(child, 'exit').then(() => { throw new Error('OpenCode service exited before startup') }),
    ])
    const url = new URL(JSON.parse(line).url)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Invalid OpenCode endpoint')
    return { url, password, auth, close }
  } catch (error) {
    close()
    throw error
  }
}

// Keep the native wire protocols intact, including SSE, binary previews
// and WebSocket upgrades for the terminal.
export function relay(native, req, res, head, attach) {
  const upstream = http.request({
    host: native.url.hostname, port: native.url.port, method: req.method,
    path: req.url, headers: { ...req.headers, host: native.url.host, ...(attach && { 'accept-encoding': 'identity' }) }, agent: false,
  })
  upstream.on('error', () => {
    if (head || res.headersSent) return res.destroy()
    res.writeHead(502).end()
  })
  res.on('close', () => upstream.destroy())
  upstream.on('response', response => {
    if (head) { response.destroy(); res.destroy(); return }
    res.writeHead(response.statusCode, response.headers)
    response.on('error', () => res.destroy())
    if (!attach || response.statusCode !== 200) return response.pipe(res)
    // Keep an injected event out of the middle of a split upstream frame.
    let tail = Buffer.alloc(0), connected = false
    const events = new Transform({
      transform(chunk, encoding, done) {
        const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk
        const lf = bytes.lastIndexOf('\n\n'), crlf = bytes.lastIndexOf('\r\n\r\n')
        const end = Math.max(lf < 0 ? 0 : lf + 2, crlf < 0 ? 0 : crlf + 4)
        if (end) {
          this.push(bytes.subarray(0, end))
          if (!connected) {
            connected = true
            attach(this)
          }
        }
        tail = bytes.subarray(end)
        done()
      },
    })
    events.sendEvent = event => events.push('data: ' + JSON.stringify(event) + '\n\n')
    res.once('close', () => events.destroy())
    response.pipe(events).pipe(res)
  })
  if (head) {
    upstream.on('upgrade', (response, socket, rest) => {
      const lines = ['HTTP/1.1 101 Switching Protocols']
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        lines.push(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1])
      }
      res.write(lines.join('\r\n') + '\r\n\r\n')
      if (rest.length) res.write(rest)
      if (head.length) socket.write(head)
      socket.on('error', () => res.destroy())
      res.on('error', () => socket.destroy())
      socket.on('close', () => res.destroy())
      res.on('close', () => socket.destroy())
      res.pipe(socket).pipe(res)
    })
    upstream.end()
  } else {
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  }
}
