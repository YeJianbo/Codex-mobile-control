// Restricted workspace file tools for a Pi session the gateway launches for a
// remote (MCP) caller. The process is started with the built-in tools and
// every other extension/MCP/skill source disabled, so the tools registered
// here are the model's whole filesystem reach: no shell, no network and no
// arbitrary MCP server is opened by this module.
//
// Authority comes only from the host environment, never from a tool
// parameter or chat text:
// - CODEX_MOBILE_CONTROL_PI_WORKSPACE: the canonical workspace root. It is
//   re-canonicalized and must still be a directory, or nothing is registered.
// - CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE: exactly '1' registers the write
//   and edit tools; '0', a missing value or anything else stays read-only.
// - CODEX_MOBILE_CONTROL_PI_READONLY: exactly '1' (host-set per process by
//   piRpc, always written explicitly) registers a tool_call gate that blocks
//   every mutating tool. The local (non-remote) read-only subagent path
//   reuses this extension for that gate while keeping normal extension
//   discovery (notably the opencode-pi provider), so enforcement there is
//   the gate plus CLI tool exclusion, never --no-extensions.
//
// Every call re-resolves its path through geminiWorkspacePath (the shared
// boundary from subagentPolicy): a relative-only lexical check, realpath
// containment under the canonical root, control-character and colon
// rejection, and refusal of non-regular files and hard-linked files.
// Existing files are then used only through a handle whose device, inode and
// link count are re-verified against that resolution, and new files are
// created with the exclusive 'wx' flag, so a path swapped between the check
// and the open cannot redirect a write. Dependency closure for this file:
// node builtins plus subagentPolicy and its relative-only chain, which is
// why loading the compiled sibling from dist/services works the same way
// piTimingExtension already loads its adjacent piShellTimeoutExtension.
import path from 'node:path';
import {statSync} from 'node:fs';
import {open, opendir} from 'node:fs/promises';
import {canonicalPath, geminiWorkspacePath, insidePath} from './subagentPolicy.js';

const workspaceVariable = 'CODEX_MOBILE_CONTROL_PI_WORKSPACE';
const writeVariable = 'CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE';
const readOnlyVariable = 'CODEX_MOBILE_CONTROL_PI_READONLY';
/**
 * Tools a read-only Pi session may call: the built-in readers, the workspace
 * readers above, and the gateway-mediated peer tools (proof-checked by the
 * host, no filesystem reach). Everything else — bash/powershell/edit/write,
 * codemode/tool_search indirection, MCP tools and unknown extension tools —
 * is blocked, fail-closed on an unknown or missing name.
 */
const workspaceReaders = new Set([
  'workspace_read', 'workspace_list',
  'cross_harness_ask_parent', 'cross_harness_peers', 'cross_harness_peer_history',
  'cross_harness_peer_send', 'send_peer_message', 'publish_event',
  'huddle_me', 'declare_role', 'discover_agents', 'read_handoff',
]);
// Readback is capped at the same 64 KiB the mediated Gemini workspace reader
// allows, so one result cannot flood the model's context. Writes and edits
// may produce a larger file than a single readback, up to 256 KiB.
const maxReadBytes = 64 * 1024;
const maxWriteBytes = 256 * 1024;
const maxPathChars = 1024;
const maxDirectoryEntries = 200;

const text = (value: unknown) => ({type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value)});

/**
 * The host-injected binding for this session. Returns undefined when the
 * workspace is missing, not absolute, contains control characters or is not
 * an existing directory, which keeps every tool off a session the host did
 * not bind. Only the exact string '1' grants writes.
 */
export function workspaceBinding(env: Record<string, string | undefined> = process.env) {
  const raw = typeof env[workspaceVariable] === 'string' ? env[workspaceVariable]!.trim() : '';
  if (!raw || raw.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw) || !path.isAbsolute(raw)) return undefined;
  try {
    const root = canonicalPath(raw);
    if (root !== raw || !statSync(root).isDirectory()) return undefined;
    return {root, writable: env[writeVariable] === '1'};
  } catch {
    return undefined;
  }
}

/**
 * Tool-facing paths are workspace-relative only. Absolute paths (POSIX,
 * Windows drive, drive-relative and UNC forms), control characters and
 * colons (drive separators and NTFS alternate data streams) are refused
 * before geminiWorkspacePath applies its own lexical and realpath checks.
 */
function relativePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > maxPathChars ||
    /[\u0000-\u001f\u007f]/.test(value) || value.includes(':') ||
    path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw Error('Invalid workspace path.');
  }
  return value;
}

function relativePosix(root: string, target: string): string {
  const relative = path.relative(root, target);
  return relative === '' ? '.' : relative.split(path.sep).join('/');
}

function resolveWorkspacePath(root: string, value: unknown) {
  const {target, info} = geminiWorkspacePath(root, relativePath(value));
  return {target, info, relative: relativePosix(root, target)};
}

/**
 * Node filesystem errors carry the absolute path in their message, which a
 * remote model must not learn. The binding's own errors are already
 * path-free and pass through; filesystem failures keep only their errno
 * code so the model can still tell ENOENT from EACCES.
 */
function failure(error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && code) throw Error(`Workspace operation failed (${code}).`);
  throw error instanceof Error ? error : Error('Workspace operation failed.');
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw Error('Workspace operation aborted.');
}

function decodeText(bytes: Buffer): string {
  if (bytes.includes(0)) throw Error('A UTF-8 text file is required.');
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw Error('The file is not UTF-8 text.');
  }
}

async function readFromHandle(handle: Awaited<ReturnType<typeof open>>, cap: number): Promise<Buffer> {
  const buffer = Buffer.alloc(cap + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    if (offset > cap) throw Error('The file exceeds the size limit for this tool.');
  }
  return buffer.subarray(0, offset);
}

async function writeToHandle(handle: Awaited<ReturnType<typeof open>>, data: Buffer) {
  let offset = 0;
  while (offset < data.length) {
    const {bytesWritten} = await handle.write(data, offset, data.length - offset, offset);
    if (bytesWritten === 0) throw Error('The file could not be written completely.');
    offset += bytesWritten;
  }
}

type ResolvedPath = ReturnType<typeof resolveWorkspacePath>;

/**
 * Opens an already-resolved file and proves the handle still denotes that
 * exact file: regular file, one hard link, same device and inode as the
 * resolution, and the path still canonicalizes to the same target. Writing
 * through this handle therefore cannot be redirected by a swapped path
 * component; the inode stays pinned for the life of the handle.
 */
async function openVerifiedFile(root: string, resolved: ResolvedPath, flags: 'r' | 'r+') {
  if (!resolved.info) throw Error('File not found in this workspace.');
  const handle = await open(resolved.target, flags);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 ||
      current.dev !== resolved.info.dev || current.ino !== resolved.info.ino ||
      geminiWorkspacePath(root, resolved.relative).target !== resolved.target) {
      throw Error('The file changed before it could be accessed.');
    }
    return {handle, current};
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function writeBuffer(content: unknown): Buffer {
  if (typeof content !== 'string' || content.includes('\0')) throw Error('Invalid file content.');
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length > maxWriteBytes) throw Error(`File content exceeds the ${maxWriteBytes} byte write limit.`);
  return buffer;
}

/**
 * Pi calls the default export with its ExtensionAPI. Typed as `any` for the
 * same reason the other extensions here are: this file must load inside the
 * installed Pi without depending on its type packages from this build.
 */
export default function piWorkspaceExtension(pi: any) {
  const binding = workspaceBinding();
  const localGrant = process.env.CODEX_MOBILE_CONTROL_PI_LOCAL_WRITES;
  const localRoots: string[] | undefined = localGrant ? JSON.parse(localGrant) : undefined;
  if (localGrant) {
    pi.on('tool_call', (event: any) => {
      const name = event?.toolName;
      if (name === 'workspace_write' || name === 'workspace_edit' || workspaceReaders.has(name)) return;
      return {block: true, reason: 'This task only permits workspace tools and peer communication.'};
    });
    if (!binding?.writable || !Array.isArray(localRoots) || !localRoots.length ||
        !localRoots.every(p => typeof p === 'string' && path.isAbsolute(p))) throw Error('Invalid local Pi workspace grant.');
  }
  // Host-set read-only gate for a local Pi read-only subagent. Authority is
  // the process env only; piRpc writes the flag explicitly on every start.
  if (process.env[readOnlyVariable] === '1') {
    pi.on('tool_call', (event: any) => {
      const name = typeof event?.toolName === 'string' ? event.toolName : '';
      if (workspaceReaders.has(name) || ['read','grep','find','ls'].includes(name)) return;
      return {block: true, reason: `Read-only session: tool ${name || '(unknown)'} is blocked by the host read-only extension; file writes and shell execution are not permitted. Report findings instead of editing.`};
    });
    pi.on('before_agent_start', (event: any) => {
      const guidelines = event?.systemPromptOptions?.promptGuidelines;
      if (Array.isArray(guidelines)) guidelines.push('This session is read-only: the host blocks file-writing and shell tools. Inspect and report; do not attempt edits, writes or commands that modify files.');
    });
  }
  // No host binding: register no workspace tools, exactly like an unbound peer session.
  if (!binding) return;
  const {root, writable} = binding;
  const pathSchema = {type: 'string', minLength: 1, maxLength: maxPathChars};
  const readAnnotations = {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false};
  const writeAnnotations = {readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false};

  pi.registerTool({
    name: 'workspace_read',
    label: '读取工作区文件',
    description: '读取工作区内的 UTF-8 文本文件（最大 64 KiB）。path 必须是相对工作区的路径，不能是绝对路径；符号链接越界、硬链接和设备文件会被拒绝。',
    parameters: {type: 'object', properties: {path: pathSchema}, required: ['path'], additionalProperties: false},
    annotations: readAnnotations,
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      try {
        assertNotAborted(signal);
        const resolved = resolveWorkspacePath(root, params?.path);
        if (!resolved.info?.isFile()) throw Error('File not found in this workspace.');
        if (resolved.info.size > maxReadBytes) throw Error(`Text file exceeds the ${maxReadBytes} byte read limit.`);
        const {handle} = await openVerifiedFile(root, resolved, 'r');
        let bytes: Buffer;
        try {
          bytes = await readFromHandle(handle, maxReadBytes);
        } finally {
          await handle.close();
        }
        return {content: [text(decodeText(bytes))], details: {path: resolved.relative, bytes: bytes.length}};
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: 'workspace_list',
    label: '列出工作区目录',
    description: '列出工作区内的一个目录（最多 200 项，目录在前）。path 为相对路径，可省略，默认工作区根目录。符号链接和特殊文件不会列出。',
    parameters: {type: 'object', properties: {path: pathSchema}, additionalProperties: false},
    annotations: readAnnotations,
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      try {
        assertNotAborted(signal);
        const resolved = resolveWorkspacePath(root, params?.path === undefined ? '.' : params.path);
        if (!resolved.info?.isDirectory()) throw Error('Directory not found in this workspace.');
        const entries: {name: string; type: 'directory' | 'file'; path: string}[] = [];
        let truncated = false;
        const directory = await opendir(resolved.target);
        for await (const entry of directory) {
          if (!entry.isDirectory() && !entry.isFile()) continue;
          if (entries.length >= maxDirectoryEntries) {
            truncated = true;
            break;
          }
          entries.push({
            name: entry.name,
            type: entry.isDirectory() ? 'directory' : 'file',
            path: resolved.relative === '.' ? entry.name : `${resolved.relative}/${entry.name}`,
          });
        }
        entries.sort((a, b) => a.type === b.type
          ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
          : (a.type === 'directory' ? -1 : 1));
        const value = {path: resolved.relative, entries, truncated};
        return {content: [text(value)], details: value};
      } catch (error) {
        return failure(error);
      }
    },
  });

  // Read-only sessions never register a write surface at all.
  if (!writable) return;

  function resolveWrite(value: unknown) {
    const resolved = resolveWorkspacePath(root, value);
    if (localRoots) {
      const lexical = path.resolve(root, relativePath(value));
      const protectedPath = (file:string) => path.relative(root,file).split(path.sep)
        .some(segment => /^(?:\.git|\.codex|\.agents)[. ]*$/i.test(segment));
      if (protectedPath(lexical) || protectedPath(resolved.target) ||
          !localRoots.some(dir => insidePath(dir, lexical) && insidePath(dir, resolved.target))) {
        throw Error('File is outside this task’s writable paths.');
      }
    }
    return resolved;
  }

  pi.registerTool({
    name: 'workspace_write',
    label: '写入工作区文件',
    description: '新建或覆盖工作区内的 UTF-8 文本文件（最大 256 KiB）。path 必须是相对路径，父目录必须已存在，本工具不会新建目录。已存在的文件只通过已校验句柄覆盖，链接文件和硬链接会被拒绝。',
    parameters: {
      type: 'object',
      properties: {path: pathSchema, content: {type: 'string', maxLength: maxWriteBytes}},
      required: ['path', 'content'],
      additionalProperties: false,
    },
    annotations: {...writeAnnotations, idempotentHint: true},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      try {
        assertNotAborted(signal);
        const data = writeBuffer(params?.content);
        const resolved = resolveWrite(params?.path);
        if (!resolved.info) {
          // Secure creation: the parent must canonicalize inside the
          // workspace and already exist, and 'wx' refuses to follow or
          // replace anything that appears at the target in the meantime.
          // The handle is re-verified against a fresh resolution before a
          // single byte is written.
          const parent = path.dirname(resolved.target);
          if (!statSync(parent, {throwIfNoEntry: false})?.isDirectory() ||
            geminiWorkspacePath(root, relativePosix(root, parent)).target !== parent) {
            throw Error('Parent directory does not exist in this workspace.');
          }
          const handle = await open(resolved.target, 'wx', 0o666);
          try {
            const created = await handle.stat();
            const again = geminiWorkspacePath(root, resolved.relative);
            if (!created.isFile() || created.nlink !== 1 || again.target !== resolved.target ||
              !again.info || again.info.dev !== created.dev || again.info.ino !== created.ino) {
              throw Error('The file changed before it could be written.');
            }
            await writeToHandle(handle, data);
          } finally {
            await handle.close();
          }
          const value = {path: resolved.relative, bytes: data.length, created: true};
          return {content: [text(value)], details: value};
        }
        if (!resolved.info.isFile()) throw Error('Unsupported workspace file.');
        const {handle} = await openVerifiedFile(root, resolved, 'r+');
        try {
          await handle.truncate(0);
          await writeToHandle(handle, data);
        } finally {
          await handle.close();
        }
        const value = {path: resolved.relative, bytes: data.length, created: false};
        return {content: [text(value)], details: value};
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: 'workspace_edit',
    label: '编辑工作区文件',
    description: '把工作区文本文件中唯一出现的 oldText 替换为 newText，替换后的文件最大 256 KiB。oldText 必须恰好出现一次；出现零次或多次都会拒绝且不改动原文件。',
    parameters: {
      type: 'object',
      properties: {
        path: pathSchema,
        oldText: {type: 'string', minLength: 1, maxLength: maxWriteBytes},
        newText: {type: 'string', maxLength: maxWriteBytes},
      },
      required: ['path', 'oldText', 'newText'],
      additionalProperties: false,
    },
    annotations: writeAnnotations,
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      try {
        assertNotAborted(signal);
        const oldText = params?.oldText;
        const newText = params?.newText;
        if (typeof oldText !== 'string' || !oldText || oldText.includes('\0') ||
          typeof newText !== 'string' || newText.includes('\0')) {
          throw Error('Invalid replacement text.');
        }
        const resolved = resolveWrite(params?.path);
        if (!resolved.info?.isFile()) throw Error('File not found in this workspace.');
        const {handle, current} = await openVerifiedFile(root, resolved, 'r+');
        try {
          if (current.size > maxWriteBytes) throw Error(`Text file exceeds the ${maxWriteBytes} byte edit limit.`);
          const bytes = await readFromHandle(handle, maxWriteBytes);
          const original = decodeText(bytes);
          let occurrences = 0;
          let at = -1;
          for (let from = 0; ;) {
            const found = original.indexOf(oldText, from);
            if (found === -1) break;
            occurrences += 1;
            at = found;
            if (occurrences > 1) break;
            from = found + 1;
          }
          if (occurrences === 0) throw Error('The text to replace was not found in this file.');
          if (occurrences > 1) throw Error('The text to replace occurs more than once in this file.');
          const updated = original.slice(0, at) + newText + original.slice(at + oldText.length);
          const data = Buffer.from(updated, 'utf8');
          if (data.length > maxWriteBytes) throw Error(`File content exceeds the ${maxWriteBytes} byte write limit.`);
          // Refuse to overwrite a file another writer changed under us:
          // the handle must still be the file we read, byte for byte in
          // size and modification time, and still resolve inside.
          const before = await handle.stat();
          if (!before.isFile() || before.nlink !== 1 || before.dev !== current.dev || before.ino !== current.ino ||
            before.size !== bytes.length || before.mtimeMs !== current.mtimeMs ||
            geminiWorkspacePath(root, resolved.relative).target !== resolved.target) {
            throw Error('The file changed before it could be edited.');
          }
          await handle.truncate(0);
          await writeToHandle(handle, data);
          const value = {path: resolved.relative, bytes: data.length, replacements: 1};
          return {content: [text(value)], details: value};
        } finally {
          await handle.close();
        }
      } catch (error) {
        return failure(error);
      }
    },
  });
}
