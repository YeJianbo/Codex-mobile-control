import { mkdtemp, mkdir, open, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { geminiWorkspacePath } from './subagentPolicy.js';

export const geminiDebugCommands = ['node', 'python3', 'php', 'gcc', 'g++', 'bash'] as const;
const skipped = new Set(['.git', '.tmp', 'node_modules', 'dist', 'build', '.gradle', '.venv', '__pycache__']);
const maxBytes = 128 * 1024 * 1024;
const maxFiles = 12_000;

function socketFilter(architecture: string) {
  const architectures: Record<string, { audit: number; socket: number }> = {
    x86_64: { audit: 0xc000003e, socket: 41 }, aarch64: { audit: 0xc00000b7, socket: 198 },
  };
  const abi = architectures[architecture];
  if (!abi) throw Error('This WSL architecture is unsupported for isolated debugging.');
  const load = 0x20, equal = 0x15, greater = 0x25, greaterOrEqual = 0x35, ret = 0x06;
  const kill = 0x80000000, deny = 0x00050001, allow = 0x7fff0000;
  // struct seccomp_data: syscall number at 0, audit architecture at 4, arg0 at 16.
  // Block host transports and io_uring, which can submit socket operations
  // without going through the socket syscall inspected by this filter.
  const instructions = [
    [load, 0, 0, 4], [equal, 1, 0, abi.audit], [ret, 0, 0, kill],
    [load, 0, 0, 0], [greaterOrEqual, 0, 1, 0x40000000], [ret, 0, 0, kill],
    [greaterOrEqual, 0, 2, 425], [greater, 1, 0, 427], [ret, 0, 0, deny],
    [equal, 0, 5, abi.socket], [load, 0, 0, 16],
    [equal, 2, 0, 40], [equal, 1, 0, 1], [equal, 0, 1, 17],
    [ret, 0, 0, deny], [ret, 0, 0, allow],
  ];
  const program = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, jt, jf, value], index) => {
    const offset = index * 8;
    program.writeUInt16LE(code, offset);
    program.writeUInt8(jt, offset + 2);
    program.writeUInt8(jf, offset + 3);
    program.writeUInt32LE(value, offset + 4);
  });
  return program;
}

export async function runGeminiWorkspaceDebug(
  distro: string, project: string, paths: string[], runtime: typeof geminiDebugCommands[number], args: string[],
) {
  if (process.platform !== 'win32') throw Error('This gateway has no configured WSL debug runtime.');
  const wsl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
  const temp = await realpath(os.tmpdir());
  const snapshot = await mkdtemp(path.join(temp, 'cmc-gemini-debug-'));
  const sourceRoot = path.join(snapshot, 'sources');
  let count = 0;
  let bytes = 0;
  const copied = new Set<string>();
  const copy = async (relative: string) => {
    const normalized = path.relative(project, path.resolve(project, relative));
    if (copied.has(normalized)) return;
    copied.add(normalized);
    const { target, info } = geminiWorkspacePath(project, relative);
    if (!info) throw Error('Debug source file is missing.');
    const output = path.join(sourceRoot, normalized);
    if (++count > maxFiles) throw Error('Debug snapshot too large. Select fewer paths.');
    if (info.isDirectory()) {
      await mkdir(output, { recursive: true });
      const directory = await opendir(target);
      for await (const entry of directory) {
        if (!skipped.has(entry.name) && (entry.isFile() || entry.isDirectory())) {
          await copy(path.join(relative, entry.name));
        }
      }
      return;
    }
    if (bytes + info.size > maxBytes) throw Error('Debug snapshot too large. Select fewer paths.');
    await mkdir(path.dirname(output), { recursive: true });
    const source = await open(target, 'r');
    try {
      const current = await source.stat();
      if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev ||
        bytes + current.size > maxBytes) throw Error('Debug source changed while creating the snapshot.');
      const content = Buffer.alloc(current.size);
      const { bytesRead } = await source.read(content, 0, content.length);
      if (bytesRead !== content.length) throw Error('Debug source changed while creating the snapshot.');
      bytes += bytesRead;
      await writeFile(output, content);
    } finally {
      await source.close();
    }
  };
  try {
    for (const relative of paths) await copy(relative);
    const wslExec = ['-d', distro, '--exec'];
    const mapPath = execa(wsl, [...wslExec, '/usr/bin/wslpath', '-a', snapshot], { windowsHide: true, timeout: 10_000 });
    const readArch = execa(wsl, [...wslExec, '/usr/bin/uname', '-m'], { windowsHide: true, timeout: 10_000 });
    const [mapped, architecture] = await Promise.all([mapPath, readArch]);
    const linuxPath = mapped.stdout.trim();
    if (!linuxPath.startsWith('/')) throw Error('Could not map the debug snapshot to WSL.');
    await writeFile(path.join(snapshot, 'seccomp.bpf'), socketFilter(architecture.stdout.trim()));
    const result = await execa(wsl, [...wslExec, '/bin/sh', '-c',
      'filter=$1; shift; exec /usr/bin/bwrap --seccomp 3 "$@" 3<"$filter"', 'gemini-sandbox', linuxPath + '/seccomp.bpf',
      '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
      '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
      '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib', '--tmpfs', '/usr/lib/wsl',
      '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--ro-bind-try', '/usr/include', '/usr/include',
      '--ro-bind-try', '/usr/share', '/usr/share', '--ro-bind-try', '/usr/libexec', '/usr/libexec',
      '--ro-bind-try', '/usr/local/lib/cmc-gemini/node', '/runtime-node',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp',
      '--ro-bind', linuxPath + '/sources', '/staged', '--size', '268435456', '--tmpfs', '/workspace', '--chdir', '/workspace',
      '--', '/usr/bin/timeout', '--kill-after=2s', '30s', '/bin/sh', '-c',
      'cp -R /staged/. /workspace || exit; if [ "$1" = /usr/bin/node ] && [ -x /runtime-node ]; then shift; exec /runtime-node "$@"; fi; exec "$@"',
      'gemini-debug', `/usr/bin/${runtime}`, ...args,
    ], { windowsHide: true, timeout: 45_000, all: true, reject: false, maxBuffer: 128 * 1024 });
    return { exitCode: result.exitCode ?? null, output: (result.all ?? '').slice(0, 48_000),
      timedOut: result.timedOut || result.exitCode === 124, snapshotFiles: count };
  } finally {
    if (path.dirname(await realpath(snapshot)) === temp) await rm(snapshot, { recursive: true, force: true });
  }
}
