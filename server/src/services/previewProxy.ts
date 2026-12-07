import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ServerConfig } from "../types.js";
import { resolveRawFile } from "./workspaceFiles.js";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";

export const FILE_PREVIEW_TTL_MS = 60 * 60 * 1000;
const HTML_ENTRY_EXTENSIONS = new Set(["html", "htm"]);
// Restrict relative assets loaded by standalone HTML previews to web-renderable
// static types so an HTML document in project root cannot pull configs or keys.
const HTML_ASSET_EXTENSIONS = new Set([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "json",
  "map",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp4",
  "webm",
  "mp3",
  "wav",
  "ogg",
  "wasm",
  "txt",
  "xml",
  "csv",
]);

export type FilePreviewMode = "single" | "html-document";

export type FilePreviewGrant = {
  id: string;
  mode: FilePreviewMode;
  projectId: string;
  normalizedPath: string;
  entryDir: string;
  authorizedRealPath: string;
  authorizedDirRealPath: string;
  issuedAt: number;
  expiresAt: number;
};

export class PreviewAuthorizationError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

type Preview = { origin: string; expiresAt: number };
const previews = new Map<string, Preview>();
const previewSockets = new WebSocketServer({ noServer: true });
const filePreviews = new Map<string, FilePreviewGrant>();

function normalizePathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function normalizeRelativePreviewPath(rawPath: string): string | null {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const slashNormalized = decoded.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!slashNormalized || path.posix.isAbsolute("/" + slashNormalized) && /^[a-zA-Z]:/.test(slashNormalized)) {
    return null;
  }
  const segments = slashNormalized.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  const normalized = path.posix.normalize(slashNormalized);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

function isRealPathInside(parentRealPath: string, targetRealPath: string): boolean {
  const relative = path.relative(normalizePathKey(parentRealPath), normalizePathKey(targetRealPath));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function hasHiddenSegment(normalizedPath: string): boolean {
  return normalizedPath.split("/").some((segment) => segment.startsWith("."));
}

function extensionOf(fileName: string): string {
  const base = path.posix.basename(fileName);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function clearExpiredFilePreviewGrants(now = Date.now()): number {
  let removed = 0;
  for (const [id, item] of filePreviews) {
    if (item.expiresAt <= now) {
      filePreviews.delete(id);
      removed += 1;
    }
  }
  return removed;
}

export function invalidateFilePreviewGrant(grantId: string): boolean {
  return filePreviews.delete(grantId);
}

export function clearAllFilePreviewGrants(): void {
  filePreviews.clear();
}

export function getFilePreviewGrant(grantId: string): FilePreviewGrant | undefined {
  return filePreviews.get(grantId);
}

export async function issueFilePreviewGrant(
  config: ServerConfig,
  input: { projectId: string; path: string; ttlMs?: number; now?: number },
): Promise<{ grant: FilePreviewGrant; url: string }> {
  if (!input?.projectId || !input.path) {
    throw new PreviewAuthorizationError(400, "请选择要预览的文件");
  }
  const normalizedPath = normalizeRelativePreviewPath(input.path);
  if (!normalizedPath) {
    throw new PreviewAuthorizationError(400, "非法的预览文件路径");
  }
  // Keep resolveRawFile first so directories still surface OutputDirectoryError (HTTP 409).
  const resolved = await resolveRawFile(config, input.projectId, normalizedPath);
  const now = input.now ?? Date.now();
  clearExpiredFilePreviewGrants(now);

  const authorizedRealPath = await fs.realpath(resolved.absolutePath);
  const authorizedDirRealPath = await fs.realpath(path.dirname(resolved.absolutePath));
  const dir = path.posix.dirname(normalizedPath);
  const entryDir = dir === "." ? "" : dir;
  const ext = extensionOf(resolved.fileName);
  const mode: FilePreviewMode = HTML_ENTRY_EXTENSIONS.has(ext) ? "html-document" : "single";
  const ttlMs = input.ttlMs ?? FILE_PREVIEW_TTL_MS;
  const id = randomUUID();
  const grant: FilePreviewGrant = {
    id,
    mode,
    projectId: input.projectId,
    normalizedPath,
    entryDir,
    authorizedRealPath,
    authorizedDirRealPath,
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
  filePreviews.set(id, grant);

  return {
    grant,
    url: `/preview/file/${id}/${normalizedPath.split("/").map(encodeURIComponent).join("/")}`,
  };
}

export async function authorizeFilePreviewRequest(
  config: ServerConfig,
  grantId: string,
  requestedWildcardPath: string,
  options: { now?: number } = {},
): Promise<{
  grant: FilePreviewGrant;
  file: { absolutePath: string; fileName: string };
  normalizedPath: string;
  isEntry: boolean;
}> {
  const now = options.now ?? Date.now();
  const grant = filePreviews.get(grantId);
  if (!grant || grant.expiresAt <= now) {
    if (grant) filePreviews.delete(grantId);
    throw new PreviewAuthorizationError(410, "预览已过期，请重新打开。");
  }

  const normalizedRequestPath = normalizeRelativePreviewPath(requestedWildcardPath);
  if (!normalizedRequestPath) {
    throw new PreviewAuthorizationError(403, "无权访问未授权的预览路径");
  }

  const isExactEntryPath =
    normalizePathKey(normalizedRequestPath) === normalizePathKey(grant.normalizedPath);

  if (grant.mode === "single") {
    if (!isExactEntryPath) {
      throw new PreviewAuthorizationError(403, "无权访问未授权的预览文件");
    }
  } else {
    if (!isExactEntryPath) {
      if (grant.entryDir) {
        const expectedPrefix = normalizePathKey(grant.entryDir + "/");
        if (!normalizePathKey(normalizedRequestPath).startsWith(expectedPrefix)) {
          throw new PreviewAuthorizationError(403, "无权访问 HTML 预览目录之外的文件");
        }
      }
      if (hasHiddenSegment(normalizedRequestPath)) {
        throw new PreviewAuthorizationError(403, "无权访问隐藏文件或配置路径");
      }
      if (!HTML_ASSET_EXTENSIONS.has(extensionOf(normalizedRequestPath))) {
        throw new PreviewAuthorizationError(403, "无权加载非网页静态资源文件");
      }
    }
  }

  // Always re-run resolveRawFile so live project boundaries and directory checks apply.
  let file: { absolutePath: string; fileName: string };
  try {
    file = await resolveRawFile(config, grant.projectId, normalizedRequestPath);
  } catch (error) {
    if (
      error instanceof Error &&
      /^(?:非法路径|路径越界|符号链接指向项目目录之外)$/.test(error.message)
    ) {
      throw new PreviewAuthorizationError(403, error.message);
    }
    throw error;
  }
  const resolvedRealPath = await fs.realpath(file.absolutePath);
  const isEntry = normalizePathKey(resolvedRealPath) === normalizePathKey(grant.authorizedRealPath);

  if (grant.mode === "single") {
    if (!isEntry) {
      throw new PreviewAuthorizationError(403, "无权访问未授权的预览文件");
    }
  } else if (!isEntry && !isRealPathInside(grant.authorizedDirRealPath, resolvedRealPath)) {
    throw new PreviewAuthorizationError(403, "无权访问 HTML 预览目录之外的真实路径");
  }

  return { grant, file, normalizedPath: normalizedRequestPath, isEntry };
}

function localTarget(input: string): URL {
  const url = new URL(input);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("只允许预览电脑本机的 HTTP 或 HTTPS 服务");
  }
  return url;
}

export function registerPreviewProxy(
  app: FastifyInstance,
  config: ServerConfig,
): void {
  app.post("/api/preview/file", async (request, reply) => {
    const body = request.body as { projectId: string; path: string };
    try {
      const { url } = await issueFilePreviewGrant(config, body);
      return { url };
    } catch (error) {
      if (error instanceof PreviewAuthorizationError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });
  app.get("/preview/file/:id/*", async (request, reply) => {
    const params = request.params as { id: string; "*": string };
    let authorized;
    try {
      authorized = await authorizeFilePreviewRequest(config, params.id, params["*"]);
    } catch (error) {
      if (error instanceof PreviewAuthorizationError) {
        return reply.code(error.statusCode).send(error.message);
      }
      throw error;
    }
    const { file, normalizedPath } = authorized;
    const ext = file.fileName.split(".").pop()?.toLowerCase() ?? "";
    const type =
      (
        {
          html: "text/html",
          htm: "text/html",
          svg: "image/svg+xml",
          css: "text/css",
          js: "text/javascript",
          mjs: "text/javascript",
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          webp: "image/webp",
          gif: "image/gif",
          json: "application/json",
          pdf: "application/pdf",
        } as Record<string, string>
      )[ext] ?? "application/octet-stream";
    reply
      .type(
        /html|css|javascript|json|svg/.test(type)
          ? `${type}; charset=utf-8`
          : type,
      )
      .header("Cache-Control", "no-store")
      .header("Access-Control-Allow-Origin", "*");
    // Rewritable types are re-rendered in memory, so they get a tight cap;
    // everything else streams straight off disk (with single-range support for
    // downloads and media seeking) and only carries the ceiling as a guard.
    const rewriteRequired = /html|css|javascript/.test(type) || type === "image/svg+xml";
    const maxBytes = rewriteRequired ? 8 * 1024 * 1024 : 64 * 1024 * 1024;
    const stat = await fs.stat(file.absolutePath).catch(() => null);
    if (!stat) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (stat.size > maxBytes) {
      return reply.code(413).send({ error: "preview_file_too_large", maxBytes });
    }
    if ((request.query as { download?: string }).download === "1") {
      reply.header(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      );
    }
    if (!rewriteRequired) {
      // Single byte range per RFC 7233; multi-range requests fall back to the
      // whole file, which every client handles.
      const range = /^bytes=(\d*)-(\d*)$/.exec(
        (request.headers.range ?? "").trim(),
      );
      let start = 0;
      let end = Math.max(0, stat.size - 1);
      let partial = false;
      if (range && (range[1] || range[2])) {
        if (range[1]) {
          start = Math.min(Number(range[1]), stat.size);
          end = range[2] ? Math.min(Number(range[2]), end) : end;
        } else {
          // bytes=-N is a suffix range.
          start = Math.max(0, stat.size - Number(range[2]));
        }
        if (start > end || start >= stat.size) {
          return reply
            .code(416)
            .header("Content-Range", `bytes */${stat.size}`)
            .send();
        }
        partial = start !== 0 || end !== stat.size - 1;
      }
      if (partial) reply.header("Content-Range", `bytes ${start}-${end}/${stat.size}`);
      reply.header("Accept-Ranges", "bytes").header("Content-Length", String(end - start + 1));
      if (stat.size === 0) {
        // createReadStream rejects on an empty range; an empty buffer answers
        // the request without touching file handles.
        reply.code(partial ? 206 : 200);
        return reply.send(Buffer.alloc(0));
      }
      reply.code(partial ? 206 : 200);
      let handle: fs.FileHandle | undefined;
      try {
        handle = await fs.open(file.absolutePath, "r");
        const stream = handle.createReadStream({ start, end, autoClose: true });
        // A client that walks away must release the handle promptly, and a
        // mid-stream failure (file shrunk under us) must not hang the socket.
        request.raw.on("close", () => stream.destroy());
        stream.on("error", () => {
          stream.destroy();
          if (!reply.raw.writableEnded) reply.raw.destroy();
        });
        return await reply.send(stream);
      } catch (error) {
        await handle?.close().catch(() => {});
        throw error;
      }
    }
    const bytes = await fs.readFile(file.absolutePath);
    return reply.send(
      /html|css|javascript/.test(type)
        ? rewriteContent(
            bytes.toString("utf8"),
            type,
            new URL(`http://workspace/${normalizedPath}`),
            `/preview/file/${params.id}`,
          )
        : bytes,
    );
  });
  app.post("/api/preview", async (request) => {
    const input = (request.body as { url?: string })?.url;
    if (!input) throw new Error("请输入预览地址");
    const target = localTarget(input);
    for (const [id, preview] of previews)
      if (preview.expiresAt < Date.now()) previews.delete(id);
    const id = randomUUID();
    previews.set(id, {
      origin: target.origin,
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    return {
      url: `/preview/site/${id}${target.pathname}${target.search}${target.hash}`,
    };
  });

  app.route({
    method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    url: "/preview/site/:id/*",
    handler: async (request, reply) => {
      const params = request.params as { id: string; "*": string };
      const preview = previews.get(params.id);
      if (!preview || preview.expiresAt < Date.now())
        return reply.code(410).send("预览已过期，请重新打开。");
      reply
        .header("Access-Control-Allow-Origin", "*")
        .header(
          "Access-Control-Allow-Methods",
          "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
        )
        .header(
          "Access-Control-Allow-Headers",
          "Content-Type, Authorization, Accept",
        );
      if (request.method === "OPTIONS") return reply.code(204).send();
      const query = request.url.includes("?")
        ? request.url.slice(request.url.indexOf("?"))
        : "";
      let target = localTarget(`${preview.origin}/${params["*"]}${query}`);
      let response: Response | undefined;
      const headers: Record<string, string> = {};
      for (const name of ["accept", "content-type", "authorization"]) {
        const value = request.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      let method = request.method;
      let body =
        request.body == null
          ? undefined
          : Buffer.isBuffer(request.body)
            ? new Uint8Array(request.body).buffer
            : typeof request.body === "string"
              ? request.body
              : JSON.stringify(request.body);
      for (let redirect = 0; redirect < 5; redirect++) {
        response = await fetch(target, {
          method,
          headers,
          body: ["GET", "HEAD"].includes(method) ? undefined : body,
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
        });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
          target = localTarget(new URL(location, target).href);
          if (target.origin !== preview.origin)
            throw new Error("预览重定向不能切换服务地址");
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) &&
              method === "POST")
          ) {
            method = "GET";
            body = undefined;
          }
        } else break;
      }
      if (!response) throw new Error("预览服务无响应");
      const type =
        response.headers.get("content-type") ?? "application/octet-stream";
      reply
        .code(response.status)
        .type(type)
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*");
      if (type.includes("text/event-stream") && response.body) {
        return reply.send(
          Readable.fromWeb(
            response.body as import("node:stream/web").ReadableStream,
          ),
        );
      }
      if (!/html|css|javascript/.test(type))
        return reply.send(Buffer.from(await response.arrayBuffer()));
      return reply.send(
        rewriteContent(
          await response.text(),
          type,
          target,
          `/preview/site/${params.id}`,
          true,
        ),
      );
    },
  });
}

function rewriteContent(
  content: string,
  type: string,
  target: URL,
  prefix: string,
  runtime = false,
): string {
  const rewrite = (value: string) => {
    if (
      !value ||
      /^(#|data:|blob:|javascript:|mailto:)/i.test(value) ||
      value.startsWith(prefix)
    )
      return value;
    // Preview pages can contain template placeholders or non-standard path
    // characters; an unparseable value must pass through untouched, never 500
    // the whole preview.
    let url: URL;
    try {
      url = new URL(value, target);
    } catch {
      return value;
    }
    return url.origin === target.origin
      ? `${prefix}${url.pathname}${url.search}${url.hash}`
      : value;
  };
  if (type.includes("html")) {
    content = content.replace(
      /\b(src|href|action)\s*=\s*(["'])(.*?)\2/gi,
      (_all, attr, quote, value) => `${attr}=${quote}${rewrite(value)}${quote}`,
    );
  }
  if (/css|html/.test(type))
    content = content.replace(
      /url\(\s*(["']?)([^)'"\s]+)\1\s*\)/gi,
      (_all, quote, value) => `url(${quote}${rewrite(value)}${quote})`,
    );
  if (type.includes("javascript")) {
    content = content.replace(
      /((?:from\s*|import\s*\(?\s*)["'])(\.?\.?\/[^"']+)(["'])/g,
      (_all, before, value, after) => before + rewrite(value) + after,
    );
    content = content.replace(
      /(\b\w*createHotContext\(\s*)(["'])([^"']+)\2/g,
      (_all, before, quote, value) => before + quote + rewrite(value) + quote,
    );
  }
  if (runtime && type.includes("html")) {
    const escape = (value: string) =>
      value
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;");
    const bootstrap = `<script src="/console/assets/preview-runtime.js" data-preview-prefix="${escape(prefix)}" data-preview-upstream="${escape(target.href)}"></script>`;
    content = /<head\b[^>]*>/i.test(content)
      ? content.replace(/<head\b[^>]*>/i, (head) => head + bootstrap)
      : bootstrap + content;
  }
  return content;
}

export function handlePreviewUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://gateway");
  const match = url.pathname.match(/^\/preview\/socket\/([^/]+)(\/.*)?$/);
  if (!match) return false;
  const preview = previews.get(match[1]);
  if (!preview || preview.expiresAt < Date.now()) {
    socket.end("HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n");
    return true;
  }
  const target = new URL((match[2] || "/") + url.search, preview.origin);
  if (target.origin !== preview.origin) {
    socket.destroy();
    return true;
  }
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  const protocols = request.headers["sec-websocket-protocol"]
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const upstream = new WebSocket(target, protocols, {
    handshakeTimeout: 10000,
    headers: { Origin: preview.origin },
  });
  let downstream: WebSocket | undefined;
  const expiry = setTimeout(() => {
    upstream.close();
    downstream?.close(1008, "preview expired");
  }, preview.expiresAt - Date.now());
  const dispose = () => {
    clearTimeout(expiry);
    upstream.close();
    downstream?.close();
  };
  socket.on("close", dispose);
  upstream.on("error", () => {
    if (!downstream)
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    dispose();
  });
  upstream.on("open", () => {
    if (socket.destroyed) {
      dispose();
      return;
    }
    previewSockets.handleUpgrade(request, socket, head, (client) => {
      downstream = client;
      client.on("message", (data, binary) => {
        if (upstream.readyState === WebSocket.OPEN)
          upstream.send(data, { binary });
      });
      client.on("error", dispose);
      client.on("close", dispose);
    });
  });
  upstream.on("message", (data, binary) => {
    if (downstream?.readyState !== WebSocket.OPEN) return;
    let message = data.toString();
    if (!binary) {
      try {
        const payload = JSON.parse(message);
        const prefix = `/preview/site/${match[1]}`;
        const map = (value: unknown) =>
          typeof value === "string" &&
          value.startsWith("/") &&
          !value.startsWith(prefix)
            ? prefix + value
            : value;
        if (payload.type === "update")
          for (const update of payload.updates ?? []) {
            update.path = map(update.path);
            update.acceptedPath = map(update.acceptedPath);
          }
        if (payload.type === "prune") payload.paths = payload.paths.map(map);
        if (payload.type === "full-reload") payload.path = map(payload.path);
        message = JSON.stringify(payload);
      } catch {
        /* Non-HMR messages are passed through unchanged. */
      }
    }
    downstream.send(binary ? data : message, { binary });
  });
  upstream.on("close", dispose);
  return true;
}
