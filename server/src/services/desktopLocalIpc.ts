// 两个入口共享帧协议，各自决定可用方法、错误码和宿主权限。
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { canonicalProjectPath, latestOrdinaryActivityByProject } from './projects.js';
import type { ThreadRecord } from '../types.js';

export const readRecord = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
export const readString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
export const readArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const nowIso = (): string => new Date().toISOString();

/** 参数/附件校验失败的抛出点，由各边车绑定自己的错误类与码前缀。 */
type InvalidArgument = (message: string) => never;

export function optInt(value: unknown, label: string, min: number, max: number, fallback: number, invalidArgument: InvalidArgument): number {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < min || num > max) invalidArgument(`${label}无效`);
  return num;
}

export function optString(value: unknown, label: string, invalidArgument: InvalidArgument, max = 4096): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) invalidArgument(`${label}无效`);
  return value;
}

/**
 * 直连附件只接受网关上传编号引用（图片 uuid.ext、文件 uuid），与网关
 * `imageUploads.imagePath` / `fileUploads.directory` 的编号格式同源。
 * 只构造新的 {id,name} / {id,name,mime,size} 对象，path/url 等字段一律
 * 不透传；本体由宿主/网关实现按编号从本地上传租约目录解析。校验无任何
 * I/O，必须在建会话/提交回合等写入之前完成，校验失败不产生写入。
 */
const UPLOADED_IMAGE_ID = /^[a-f\d-]{36}\.(png|jpg|gif|webp)$/i;
const UPLOADED_FILE_ID = /^[a-f\d-]{36}$/i;
export function readAttachmentRefs(params: Record<string, any>, invalidArgument: InvalidArgument): {
  images: { id: string; name: string }[];
  files: { id: string; name: string; mime: string; size: number }[];
} {
  const rawImages = params.images === undefined ? [] : readArray(params.images);
  if (params.images !== undefined && !Array.isArray(params.images)) invalidArgument('图片附件无效');
  if (rawImages.length > 8) invalidArgument('每条消息最多 8 张图片');
  const images = rawImages.map(item => {
    const record = readRecord(item);
    const id = readString(record?.id) ?? '';
    if (!record || !UPLOADED_IMAGE_ID.test(id)) invalidArgument('图片附件编号无效，请重新添加附件');
    return { id, name: (readString(record.name) ?? '图片').slice(0, 160) };
  });
  const rawFiles = params.files === undefined ? [] : readArray(params.files);
  if (params.files !== undefined && !Array.isArray(params.files)) invalidArgument('文件附件无效');
  if (rawFiles.length > 8) invalidArgument('每条消息最多 8 个文件');
  const files = rawFiles.map(item => {
    const record = readRecord(item);
    const id = readString(record?.id) ?? '';
    if (!record || !UPLOADED_FILE_ID.test(id)) invalidArgument('文件附件编号无效，请重新添加附件');
    const mimeRaw = (readString(record.mime) ?? '').split(';', 1)[0].trim().toLowerCase();
    const size = Number(record.size);
    return {
      id,
      name: (readString(record.name) ?? '附件').slice(0, 160),
      mime: /^[\w.+-]+\/[\w.+-]+$/.test(mimeRaw) ? mimeRaw : 'application/octet-stream',
      size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0,
    };
  });
  return { images, files };
}

export type LocalProject = { id: string; name: string; path: string; trusted: boolean; lastActivityAt?: string };

/**
 * 项目列表聚合（两端同源）：调用方给的 roots + 已读线程的 cwd 去重，按
 * 规范路径取最近普通会话时间；无普通活动的项目省略该时间、排在最后，
 * 同时间按 name/path 排序。只回存在的目录；缓存与否由调用方决定。
 */
export async function buildLocalProjects(rootsValue: unknown, threads: ThreadRecord[]): Promise<LocalProject[]> {
  const roots = readArray(rootsValue)
    .filter((value): value is string => typeof value === 'string' && path.isAbsolute(value))
    .slice(0, 200);
  const paths = new Set<string>(roots);
  for (const thread of threads) if (thread.projectPath && path.isAbsolute(thread.projectPath)) paths.add(thread.projectPath);
  const activityByProject = latestOrdinaryActivityByProject(threads);
  const projects = await Promise.all([...paths].map(async rawPath => {
    const projectPath = canonicalProjectPath(rawPath);
    const exists = await stat(projectPath).then(value => value.isDirectory()).catch(() => false);
    const lastActivityAt = activityByProject.get(projectPath.toLowerCase());
    const project: LocalProject = {
      // 与 services/projects.ts 的 projectId 同算法，保持两处项目编号一致。
      id: createHash('sha256').update(projectPath.toLowerCase()).digest('hex').slice(0, 16),
      name: path.basename(projectPath) || projectPath,
      path: projectPath,
      trusted: exists,
      ...(lastActivityAt ? { lastActivityAt } : {}),
    };
    return project;
  }));
  return projects.filter(project => project.trusted).sort((a, b) => {
    const aAt = a.lastActivityAt ? Date.parse(a.lastActivityAt) : Number.NEGATIVE_INFINITY;
    const bAt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : Number.NEGATIVE_INFINITY;
    if (aAt !== bAt) return bAt - aAt;
    return a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
  });
}

export type DesktopLocalSidecarIoBase = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  token?: string;
  allowWrites?: boolean;
};

/** 共用 sidecar 循环对 transport 的结构要求（两端 transport 均满足）。 */
export type DesktopLocalSidecarPort = {
  readonly allowWrites: boolean;
  call(method: string, params: Record<string, any>): Promise<unknown>;
  dispose(): void;
};

type RunDesktopLocalSidecarOptions<T extends DesktopLocalSidecarPort> = {
  io: DesktopLocalSidecarIoBase;
  token: string;
  forbiddenCode: string;
  errorCode: (error: unknown) => string;
  createTransport: (onEvent: (event: unknown) => void) => T;
  helloValue: (transport: T) => unknown;
};

// 每次 hello 都重新鉴权，令牌错误会撤销此前的握手状态。
export function runDesktopLocalSidecar<T extends DesktopLocalSidecarPort>(options: RunDesktopLocalSidecarOptions<T>): T {
  const output = options.io.output ?? process.stdout;
  const write = (frame: unknown) => { output.write(`${JSON.stringify(frame)}\n`); };
  const transport = options.createTransport(event => write({ type: 'event', event }));
  let authed = false;
  const lines = readline.createInterface({ input: options.io.input ?? process.stdin, crlfDelay: Infinity });
  lines.on('line', line => {
    if (!line.trim()) return;
    let frame: any;
    try { frame = JSON.parse(line); } catch { return; }
    const id = frame?.id;
    const method = readString(frame?.method) ?? '';
    const params = readRecord(frame?.params) ?? {};
    if (method === 'hello' || frame?.type === 'hello') {
      authed = readString(params.token ?? frame?.token) === options.token;
      const helloFrame = authed
        ? { type: 'hello', ok: true, value: options.helloValue(transport) }
        : { type: 'hello', ok: false, error: { code: options.forbiddenCode, message: '本机 IPC 令牌无效' } };
      write(id === undefined ? helloFrame : { id, ...helloFrame });
      return;
    }
    if (!authed) {
      if (id !== undefined) write({ id, ok: false, error: { code: options.forbiddenCode, message: '未完成本机 IPC 握手' } });
      return;
    }
    void transport.call(method, params).then(
      value => write({ id, ok: true, value: value ?? null }),
      error => write({
        id, ok: false,
        error: {
          code: options.errorCode(error),
          message: error instanceof Error ? error.message : String(error),
        },
      }),
    );
  });
  lines.on('close', () => transport.dispose());
  return transport;
}

export function runDesktopLocalSidecarEntry(importMetaUrl: string, start: () => DesktopLocalSidecarPort): void {
  let entryPath: string;
  try { entryPath = fileURLToPath(importMetaUrl); } catch { return; }
  if (!process.argv[1] || path.resolve(process.argv[1]) !== entryPath) return;
  const transport = start();
  const shutdown = () => { transport.dispose(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdin.on('end', () => process.exit(0));
}
