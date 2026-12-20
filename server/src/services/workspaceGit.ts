import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { rustRead } from "./rustRead.js";

export interface Change {
  commit: string;
  createdAt: string;
  files: string[];
  sessionId?: string;
  harness?: string;
  agentName?: string;
  parentId?: string;
  parentName?: string;
  taskId?: string;
  turnId?: string;
  itemId?: string;
  source: "agent" | "unknown";
  summary?: string;
}

export type ChangeMeta = Omit<Change, "commit" | "files">;

// `workspace_diff` op, `history_list` kind (Rust). Error envelopes are
// authoritative (overflow / spawn failure mirror the points where the TS
// read implementation threw; timeout is explicit from the shared 8s
// deadline); an absent reply throws instead of rerunning Git in Node.
type NativeHistoryListResult = { items?: Change[]; next?: string; error?: string; message?: string };
type NativeHistoryDetailResult = { diff?: string; truncated?: boolean; error?: string; message?: string };

const DEFAULT_MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const META_PREFIX = "cmc-meta: ";
const OPTIONAL_FIELDS = [
  "sessionId", "harness", "agentName", "parentId", "parentName",
  "taskId", "turnId", "itemId", "summary",
] as const;

interface TreeEntry { mode: string; oid: string }
interface GitResult { code: number; stdout: Buffer; stderr: string; overflow: boolean }

function runGit(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: Buffer | string; maxBuffer?: number; allowFail?: boolean; capAtLimit?: boolean } = {},
): Promise<GitResult> {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_PAGER: "cat", GIT_EXTERNAL_DIFF: "", ...(opts.env ?? {}) },
      windowsHide: true, timeout: 10000,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let overflow = false;
    let settled = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        overflow = true;
        if (opts.capAtLimit) {
          const keep = maxBuffer - (stdoutBytes - chunk.length);
          if (keep > 0) stdoutChunks.push(chunk.subarray(0, keep));
        }
        child.kill();
        if (!opts.capAtLimit && !settled) { settled = true; reject(new Error(`git ${args[0] ?? ""} 输出过大`)); }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      if (!settled) { settled = true; reject(new Error(`git 可执行文件不可用: ${error.message}`)); }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      const result: GitResult = { code: code ?? -1, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks).toString("utf8"), overflow };
      if (result.code !== 0 && !opts.allowFail && !overflow) {
        reject(new Error(result.stderr.trim() || `git ${args[0] ?? ""} 失败 (${result.code})`));
        return;
      }
      resolve(result);
    });
    child.stdin.on("error", error => { if (!settled) { settled = true; reject(error); } });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

function normalizeRelativePath(input: string): string {
  if (typeof input !== "string" || input.includes("\0")) throw new Error("非法文件路径");
  const portable = input.replaceAll("\\", "/");
  if (!portable.trim() || portable.startsWith("/") || /^[a-zA-Z]:\//.test(portable)) throw new Error("非法文件路径");
  const segments: string[] = [];
  for (const segment of portable.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || segment === ".git") throw new Error("非法文件路径");
    segments.push(segment);
  }
  if (!segments.length) throw new Error("非法文件路径");
  return segments.join("/");
}

function tryNormalizeRelativePath(input: string): string | null {
  try { return normalizeRelativePath(input); } catch { return null; }
}

function canonicalRoot(root: string): string {
  const resolved = path.resolve(root).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pickStringMeta(meta: ChangeMeta): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of OPTIONAL_FIELDS) {
    const value = (meta as Record<string, unknown>)[field];
    if (typeof value === "string" && value !== "") result[field] = value;
  }
  return result;
}

function objectId(bytes: Buffer) {
  return crypto.createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

export class WorkspaceGit {
  readonly repoDir: string;
  // One serialized writer per workspace. Reuse its private index until a failed write or restart.
  private indexedHead?: string | null;
  private readonly known = new Map<string, TreeEntry | null>();
  private initPromise: Promise<void> | null = null;

  constructor(private readonly root: string, dataDir: string) {
    const hash = crypto.createHash("sha256").update(canonicalRoot(root)).digest("hex");
    this.repoDir = path.join(dataDir, "workspace-history", `${hash}.git`);
  }

  private gitDirArgs(args: string[]): string[] {
    return ["--git-dir", this.repoDir, "-c", "core.hooksPath=" + path.join(this.repoDir, "hooks-disabled"), ...args];
  }

  private async ensureRepo(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const headExists = await fs.stat(path.join(this.repoDir, "HEAD")).then(() => true, () => false);
      if (headExists) return;
      await fs.mkdir(path.dirname(this.repoDir), { recursive: true });
      await runGit(["init", "--bare", "--object-format=sha1", this.repoDir]);
    })();
    try { await this.initPromise; } catch (error) { this.initPromise = null; throw error; }
  }

  private async headCommit(): Promise<string | null> {
    const result = await runGit(this.gitDirArgs(["rev-parse", "--verify", "-q", "HEAD"]), { allowFail: true });
    const oid = result.stdout.toString("utf8").trim();
    return result.code === 0 && /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
  }

  private async hashBlob(content: Buffer): Promise<string> {
    const result = await runGit(this.gitDirArgs(["hash-object", "-w", "-t", "blob", "--stdin"]), { input: content });
    return result.stdout.toString("utf8").trim();
  }

  // 只查询本次涉及路径在临时 index 中的条目（单条 ls-files，不读整棵树）。
  private async indexEntries(paths: string[], env: Record<string, string>): Promise<Map<string, TreeEntry>> {
    const entries = new Map<string, TreeEntry>();
    if (!paths.length) return entries;
    const result = await runGit(
      this.gitDirArgs(["ls-files", "--stage", "-z", "--", ...paths.map((p) => `:(literal)${p}`)]),
      { env },
    );
    for (const raw of result.stdout.toString("utf8").split("\0")) {
      if (!raw) continue;
      const tab = raw.indexOf("\t");
      if (tab < 0) continue;
      const [mode, oid] = raw.slice(0, tab).split(" ");
      if (mode && oid) entries.set(raw.slice(tab + 1), { mode, oid });
    }
    return entries;
  }

  private async applyIndexUpdates(updates: Map<string, TreeEntry | null>, env: Record<string, string>): Promise<void> {
    const input = [...updates].map(([file, entry]) =>
      (entry ? entry.mode + " " + entry.oid : "0 " + "0".repeat(40)) + "\t" + file + "\0").join("");
    await runGit(this.gitDirArgs(["update-index", "-z", "--index-info"]), { env, input });
  }

  private async writeTree(env: Record<string, string>): Promise<string> {
    const result = await runGit(this.gitDirArgs(["write-tree"]), { env });
    return result.stdout.toString("utf8").trim();
  }

  private async createCommit(treeOid: string, parent: string | null, subject: string, meta: Record<string, unknown>): Promise<string> {
    const createdMs = typeof meta.createdAt === "string" ? Date.parse(meta.createdAt) : NaN;
    const seconds = Math.floor((Number.isFinite(createdMs) ? createdMs : Date.now()) / 1000);
    const date = `@${seconds} +0000`;
    const args = this.gitDirArgs(["commit-tree", treeOid, ...(parent ? ["-p", parent] : []), "-F", "-"]);
    const result = await runGit(args, {
      input: subject + "\n\n" + META_PREFIX + JSON.stringify(meta) + "\n",
      env: {
        GIT_AUTHOR_NAME: String(meta.agentName || meta.harness || "cmc-workspace-history").replace(/[<>\r\n]/g, " ").slice(0,120),
        GIT_AUTHOR_EMAIL: "workspace-history@localhost",
        GIT_COMMITTER_NAME: "cmc-workspace-history",
        GIT_COMMITTER_EMAIL: "workspace-history@localhost",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
    const oid = result.stdout.toString("utf8").trim();
    await runGit(this.gitDirArgs(["update-ref", "HEAD", oid, parent ?? "0".repeat(40)]));
    return oid;
  }

  // 无显式基线时以项目 HEAD 对应 blob 为基线。路径按 cwd（root，可为嵌套子目录）解析，不要再拼 --show-prefix，
  // 否则子目录下会变成 sub/sub/file。复制 blob 内容进快照仓，不改项目仓与索引。
  private async projectBaseline(filePath: string): Promise<TreeEntry | null> {
    // 非 Git 工作区/无 HEAD 时 ls-tree 直接失败返回 null，省去额外的 rev-parse 进程。
    const listed = await runGit(["ls-tree", "-z", "HEAD", "--", `:(literal)${filePath}`], { cwd: this.root, allowFail: true }).catch(() => null);
    if (!listed || listed.code !== 0) return null;
    const raw = listed.stdout.toString("utf8").split("\0").find(Boolean);
    if (!raw) return null;
    const tab = raw.indexOf("\t");
    if (tab < 0) return null;
    const [mode, type, oid] = raw.slice(0, tab).split(" ");
    if (type !== "blob" || !oid) return null;
    const blob = await runGit(["cat-file", "blob", oid], { cwd: this.root, maxBuffer: MAX_BLOB_BYTES, allowFail: true }).catch(() => null);
    if (!blob || blob.code !== 0) return null;
    return { mode: mode ?? "100644", oid: await this.hashBlob(blob.stdout) };
  }

  async save(meta: ChangeMeta, files: Map<string, Buffer | null>, baseline?: Map<string, Buffer | null>): Promise<void> {
    const normalizeMap = (map?: Map<string, Buffer | null>) => {
      const out = new Map<string, Buffer | null>();
      if (!map) return out;
      for (const [rawPath, content] of map) {
        if (content !== null && !Buffer.isBuffer(content)) throw new Error("非法文件内容");
        out.set(normalizeRelativePath(rawPath), content);
      }
      return out;
    };
    const changedFilesMap = normalizeMap(files);
    const baselineMap = normalizeMap(baseline);
    const allPaths = [...new Set([...changedFilesMap.keys(), ...baselineMap.keys()])];
    if (!allPaths.length) return;

    const createdAt =
      typeof meta?.createdAt === "string" && meta.createdAt && Number.isFinite(Date.parse(meta.createdAt))
        ? meta.createdAt
        : new Date().toISOString();
    const baseMeta: Record<string, unknown> = {
      ...pickStringMeta(meta ?? ({} as ChangeMeta)),
      createdAt,
      source: meta?.source === "agent" ? "agent" : "unknown",
    };

    await this.ensureRepo();
    const env = { GIT_INDEX_FILE: path.join(this.repoDir, "index") };
    try {
      if (this.indexedHead === undefined) {
        this.indexedHead = await this.headCommit();
        await runGit(this.gitDirArgs(this.indexedHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"]), { env });
      }
      let head = this.indexedHead;
      const missing = allPaths.filter(file => !this.known.has(file));
      const current = await this.indexEntries(missing, env);
      for (const file of allPaths) {
        const entry = this.known.get(file);
        if (entry) current.set(file, entry);
      }

      // 基线阶段：显式基线（本轮修改前内容）与历史条目不同则先静默落基线；未传基线且历史中没有该文件时用项目 HEAD 基线。
      const desiredBaseline = new Map<string, TreeEntry | null>();
      for (const [filePath, content] of baselineMap) {
        const existing = current.get(filePath);
        if (content === null) {
          if (existing) desiredBaseline.set(filePath, null);
          continue;
        }
        if (existing?.oid !== objectId(content)) desiredBaseline.set(filePath, { mode: existing?.mode ?? "100644", oid:await this.hashBlob(content) });
      }
      for (const filePath of changedFilesMap.keys()) {
        if (baselineMap.has(filePath) || current.has(filePath)) continue;
        if (this.known.has(filePath)) continue;
        if (head) {
          const prior = await runGit(this.gitDirArgs(["log", "-1", "--format=%H", "HEAD", "--", ":(literal)" + filePath]));
          if (prior.stdout.length) continue;
        }
        const blob = await this.projectBaseline(filePath);
        if (blob) desiredBaseline.set(filePath, blob);
      }
      if (desiredBaseline.size) {
        await this.applyIndexUpdates(desiredBaseline, env);
        const tree = await this.writeTree(env);
        head = await this.createCommit(tree, head, "workspace-history baseline", {
          v: 1, kind: "baseline", createdAt, files: [...desiredBaseline.keys()],
        });
        this.indexedHead = head;
        for (const [filePath, entry] of desiredBaseline) {
          if (entry) current.set(filePath, entry); else current.delete(filePath);
        }
      }

      // 修改阶段：与（基线后的）历史条目相同则去重，不同才增量写入。
      const desired = new Map<string, TreeEntry | null>();
      const changed: string[] = [];
      for (const [filePath, content] of changedFilesMap) {
        const existing = current.get(filePath);
        if (content === null) {
          if (existing) { desired.set(filePath, null); changed.push(filePath); }
          continue;
        }
        if (existing?.oid === objectId(content)) continue;
        const oid = await this.hashBlob(content);
        desired.set(filePath, { mode: existing?.mode ?? "100644", oid });
        changed.push(filePath);
      }
      for (const file of allPaths) this.known.set(file, current.get(file) ?? null);
      if (!changed.length) return;
      await this.applyIndexUpdates(desired, env);
      const tree = await this.writeTree(env);
      const subject = String(meta.agentName || meta.harness || "工作区") + " · " + changed[0] + (changed.length > 1 ? " +" + (changed.length-1) : "");
      this.indexedHead = await this.createCommit(tree, head, subject.replace(/[\r\n]/g," ").slice(0,180), {
        v: 1, kind: "change", ...baseMeta, files: changed,
      });
      for (const [file,entry] of desired) this.known.set(file,entry);
    } catch (error) {
      this.known.clear();
      this.indexedHead = undefined;
      throw error;
    }
  }

  async list(opts: { limit: number; before?: string; agentId?: string; file?: string }): Promise<{ items: Change[]; next?: string }> {
    const rawLimit = Number(opts?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 50;
    const before = typeof opts?.before === "string" && opts.before ? opts.before.toLowerCase() : undefined;
    if (before && !/^[0-9a-f]{40,64}$/.test(before)) return { items: [] };
    const fileFilter = opts?.file ? tryNormalizeRelativePath(opts.file) : undefined;
    if (opts?.file && !fileFilter) return { items: [] };
    const agentId = typeof opts?.agentId === "string" && opts.agentId ? opts.agentId : undefined;

    const headExists = await fs.stat(path.join(this.repoDir, "HEAD")).then(() => true, () => false);
    if (!headExists) return { items: [] };

    // Rust pagination reuses workspace_diff's Git runner, caps and
    // deadline against this snapshot repo only. A Rust error envelope
    // throws here, and an absent reply (worker busy/missing) throws
    // instead of rerunning Git in Node: cmc-read is always bundled now.
    const native = await rustRead<NativeHistoryListResult>("workspace_diff", {
      kind: "history_list",
      repoDir: this.repoDir,
      limit,
      ...(before ? { before } : {}),
      ...(agentId ? { agentId } : {}),
      ...(fileFilter ? { file: fileFilter } : {}),
    }).catch(() => undefined);
    if (native?.error) {
      if (native.error === "output_too_large") throw new Error("git --git-dir 输出过大");
      if (native.error === "git_unavailable") throw new Error("git 可执行文件不可用: spawn git ENOENT");
      if (native.error === "git_timeout") throw new Error("Git 操作超时");
      throw new Error(native.message || "Git 操作失败");
    }
    if (native && Array.isArray(native.items)) {
      return native.next ? { items: native.items, next: native.next } : { items: native.items };
    }

    throw new Error("Git 读取服务暂不可用");
  }

  async detail(commit: string): Promise<{ diff: string; truncated: boolean }> {
    if (typeof commit !== "string" || !/^[0-9a-f]{4,64}$/i.test(commit)) throw new Error("变更不存在");
    const headExists = await fs.stat(path.join(this.repoDir, "HEAD")).then(() => true, () => false);
    if (!headExists) throw new Error("变更不存在");
    // Rust detail reuses workspace_diff's Git runner and deadline
    // against this snapshot repo only. Error envelopes throw here, and
    // an absent reply (worker busy/missing) throws instead of
    // rerunning Git in Node: cmc-read is always bundled now.
    const native = await rustRead<NativeHistoryDetailResult>("workspace_diff", {
      kind: "history_detail",
      repoDir: this.repoDir,
      commit,
    }).catch(() => undefined);
    if (native?.error) {
      if (native.error === "not_found") throw new Error("变更不存在");
      if (native.error === "output_too_large") throw new Error("git --git-dir 输出过大");
      if (native.error === "git_unavailable") throw new Error("git 可执行文件不可用: spawn git ENOENT");
      if (native.error === "git_timeout") throw new Error("Git 操作超时");
      if (native.error === "git_failed") throw new Error(native.message?.trim() || "生成 diff 失败");
      throw new Error(native.message || "Git 操作失败");
    }
    if (native && typeof native.diff === "string" && typeof native.truncated === "boolean") {
      return { diff: native.diff, truncated: native.truncated };
    }
    throw new Error("Git 读取服务暂不可用");
  }
}
