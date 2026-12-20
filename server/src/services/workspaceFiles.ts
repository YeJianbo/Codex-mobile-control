import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import type { DiffFileEntry, DiffHunk, FileEntry, Project, ServerConfig } from "../types.js";
import { configuredProject } from "./projects.js";
import { rustRead } from "./rustRead.js";
import {OutputDirectoryError} from './threadOutputFiles.js';

export const maxTextFileBytes = 1024 * 1024;
type DiffSource = "worktree" | "staged";
type NativeDirectoryEntry = {
  name: string;
  kind: "file" | "directory";
  size?: number;
  modifiedMs: number;
  // Final-row fields added by newer Rust builds; absent from older ones.
  path?: string;
  modifiedAt?: string;
};
type NativeDirectoryResult = NativeDirectoryEntry[] | { error: string };
type WorkspaceDiffResults = {
  project: { stat: string; diff: string };
  list: { files: DiffFileEntry[] };
  file: { path: string; diff: string };
  hunks: { path: string; hunks: DiffHunk[] };
  patch: { patch: string };
};

async function rustWorkspaceDiff<K extends keyof WorkspaceDiffResults>(
  input: { kind: K; root: string; path?: string; source?: DiffSource; index?: number },
): Promise<WorkspaceDiffResults[K]> {
  const result = await rustRead<WorkspaceDiffResults[K] | { error: string; message?: string }>("workspace_diff", input);
  // A failed reader may already have started Git. Never replay the query in Node.
  if (!result) throw new Error("Git 读取服务暂不可用");
  if (!("error" in result)) return result;
  switch (result.error) {
    case "not_git_repository": throw new Error("当前项目不是 Git 仓库");
    case "git_failed": throw new Error(result.message || "Git 操作失败");
    case "git_timeout": throw new Error("Git 操作超时");
    case "output_too_large": throw new Error(input.kind === "list" ? "Git 文件列表超过 5 MiB" : "Git 差异内容过大");
    case "missing_hunk": throw new Error("hunk 不存在或 diff 已变化");
    default: throw new Error("Git 操作失败");
  }
}

function compareDirectoryEntries(a: FileEntry, b: FileEntry): number {
  if (a.kind !== b.kind) {
    return a.kind === "directory" ? -1 : 1;
  }
  return a.name.localeCompare(b.name);
}

function projectDirectoryEntry(project: Project, absolutePath: string, entry: NativeDirectoryEntry): FileEntry {
  const fullPath = path.join(absolutePath, entry.name);
  const itemRelativePath = toPortablePath(path.relative(project.path, fullPath));
  return {
    name: entry.name,
    path: itemRelativePath,
    kind: entry.kind,
    size: entry.kind === "directory" ? undefined : entry.size,
    modifiedAt: new Date(entry.modifiedMs).toISOString(),
  };
}

function nativeDirectoryFileEntry(project: Project, absolutePath: string, entry: NativeDirectoryEntry): FileEntry {
  if (typeof entry.path === "string" && typeof entry.modifiedAt === "string") {
    // Newer Rust rows already carry the portable project-relative path and
    // ISO time; only the directory size normalization stays here. Older
    // rows (no path/modifiedAt) keep the conversion above unchanged.
    return {
      name: entry.name,
      path: entry.path,
      kind: entry.kind,
      size: entry.kind === "directory" ? undefined : entry.size,
      modifiedAt: entry.modifiedAt,
    };
  }
  return projectDirectoryEntry(project, absolutePath, entry);
}

export async function listDirectory(config: ServerConfig, projectId: string, relativePath = ""): Promise<FileEntry[]> {
  const { project, absolutePath } = await resolveWorkspacePath(config, projectId, relativePath);
  const native = await rustRead<NativeDirectoryResult>("workspace_directory", { root: absolutePath, projectRoot: project.path }).catch(() => undefined);
  if (Array.isArray(native)) {
    return native.map((entry) => nativeDirectoryFileEntry(project, absolutePath, entry)).sort(compareDirectoryEntries);
  }
  switch (native?.error) {
    case "not_directory": throw new Error("路径不是目录");
    case "not_found": throw new Error("路径不存在");
    case "permission_denied": throw new Error("无权访问目录");
    default: throw new Error("目录读取服务暂不可用");
  }
}

export async function readTextFile(config: ServerConfig, projectId: string, relativePath: string): Promise<{ content: string; encoding: "utf8"; size: number }> {
  const { absolutePath } = await resolveWorkspacePath(config, projectId, relativePath);
  const stat = await fs.stat(absolutePath);
  if (!stat.isFile()) {
    throw new Error("路径不是文件");
  }
  if (stat.size > maxTextFileBytes) {
    throw new Error("文件过大，暂不作为文本读取");
  }
  const bytes = await fs.readFile(absolutePath);
  if (bytes.includes(0)) throw new Error("二进制文件不能作为文本编辑");
  return {
    content: bytes.toString("utf8"),
    encoding: "utf8",
    size: stat.size,
  };
}

export async function writeTextFile(config: ServerConfig, projectId: string, relativePath: string, content: string): Promise<{ ok: true }> {
  const { absolutePath } = await resolveWorkspacePath(config, projectId, relativePath);
  await fs.writeFile(absolutePath, content, "utf8");
  return { ok: true };
}

export async function resolveRawFile(config: ServerConfig, projectId: string, relativePath: string): Promise<{ absolutePath: string; fileName: string }> {
  const { absolutePath } = await resolveWorkspacePath(config, projectId, relativePath);
  const stat = await fs.stat(absolutePath);
  if(stat.isDirectory())throw new OutputDirectoryError();
  if (!stat.isFile()) {
    throw new Error("路径不是文件");
  }
  return { absolutePath, fileName: path.basename(absolutePath) };
}

export async function readProjectDiff(config: ServerConfig, projectId: string): Promise<{ stat: string; diff: string }> {
  const { project } = await resolveWorkspacePath(config, projectId, "");
  return rustWorkspaceDiff({ kind: "project", root: project.path });
}

export async function listProjectDiffFiles(config: ServerConfig, projectId: string): Promise<{ files: DiffFileEntry[] }> {
  const { project } = await resolveWorkspacePath(config, projectId, "");
  const { files } = await rustWorkspaceDiff({ kind: "list", root: project.path });
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

export async function readFileDiff(config: ServerConfig, projectId: string, relativePath: string): Promise<{ path: string; diff: string }> {
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  return rustWorkspaceDiff({ kind: "file", root: project.path, path: relativePath.replaceAll("\\", "/") });
}

export async function readFileDiffHunks(config: ServerConfig, projectId: string, relativePath: string): Promise<{ path: string; hunks: DiffHunk[] }> {
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  return rustWorkspaceDiff({ kind: "hunks", root: project.path, path: relativePath.replaceAll("\\", "/") });
}

export async function acceptFileDiffHunk(config: ServerConfig, projectId: string, relativePath: string, source: DiffSource, hunkIndex: number): Promise<{ ok: true; path: string; source: DiffSource; index: number }> {
  if (source !== "worktree") {
    throw new Error("已暂存 hunk 不需要再次接受");
  }
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  const gitPath = relativePath.replaceAll("\\", "/");
  const hunk = await resolveCurrentHunk(project.path, gitPath, source, hunkIndex);
  await applyPatch(project.path, hunk.patch, ["--cached"]);
  return { ok: true, path: gitPath, source, index: hunkIndex };
}

export async function revertFileDiffHunk(config: ServerConfig, projectId: string, relativePath: string, source: DiffSource, hunkIndex: number): Promise<{ ok: true; path: string; source: DiffSource; index: number }> {
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  const gitPath = relativePath.replaceAll("\\", "/");
  const hunk = await resolveCurrentHunk(project.path, gitPath, source, hunkIndex);
  const args = source === "staged" ? ["--cached", "--reverse"] : ["--reverse"];
  await applyPatch(project.path, hunk.patch, args);
  return { ok: true, path: gitPath, source, index: hunkIndex };
}

export async function acceptFileDiff(config: ServerConfig, projectId: string, relativePath: string): Promise<{ ok: true; path: string }> {
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  const gitPath = relativePath.replaceAll("\\", "/");
  const result = await execa("git", ["add", "--", gitPath], {
    cwd: project.path,
    reject: false,
    maxBuffer: 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout || "接受文件改动失败");
  }
  return { ok: true, path: gitPath };
}

export async function acceptFileDiffs(config: ServerConfig, projectId: string, relativePaths: string[]): Promise<{ ok: true; paths: string[] }> {
  const paths: string[] = [];
  for (const relativePath of uniquePortablePaths(relativePaths)) {
    const result = await acceptFileDiff(config, projectId, relativePath);
    paths.push(result.path);
  }
  return { ok: true, paths };
}

export async function revertFileDiff(config: ServerConfig, projectId: string, relativePath: string): Promise<{ ok: true; path: string }> {
  const { project } = await resolveWorkspacePath(config, projectId, relativePath);
  const gitPath = relativePath.replaceAll("\\", "/");
  const result = await execa("git", ["restore", "--staged", "--worktree", "--", gitPath], {
    cwd: project.path,
    reject: false,
    maxBuffer: 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout || "撤销文件改动失败");
  }
  return { ok: true, path: gitPath };
}

export async function revertFileDiffs(config: ServerConfig, projectId: string, relativePaths: string[]): Promise<{ ok: true; paths: string[] }> {
  const paths: string[] = [];
  for (const relativePath of uniquePortablePaths(relativePaths)) {
    const result = await revertFileDiff(config, projectId, relativePath);
    paths.push(result.path);
  }
  return { ok: true, paths };
}

/// Lexical path check only (no fs access): normalize separators,
/// reject absolute paths and `..` segments, then confirm the resolved
/// absolute path stays inside the project root. Throws the same
/// errors as resolveWorkspacePath.
function lexicalWorkspacePath(project: Project, relativePath: string): string {
  const normalizedRelative = relativePath.replaceAll("\\", "/");
  if (path.isAbsolute(normalizedRelative) || normalizedRelative.split("/").includes("..")) {
    throw new Error("非法路径");
  }
  const absolutePath = path.resolve(project.path, normalizedRelative);
  const relativeToRoot = path.relative(project.path, absolutePath);
  if ((relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`)) || path.isAbsolute(relativeToRoot)) {
    throw new Error("路径越界");
  }
  return absolutePath;
}

/// Single-project selection plus the lexical check, with no fs I/O.
/// Returns undefined for an unknown project or an illegal/escaping
/// path so direct-read permit issuance can simply decline (the Node
/// path re-validates with realpath and throws the original errors).
export function configuredWorkspacePath(
  config: ServerConfig,
  projectId: string,
  relativePath: string,
): { project: Project; absolutePath: string } | undefined {
  const project = configuredProject(config, projectId);
  if (!project) return undefined;
  try {
    return { project, absolutePath: lexicalWorkspacePath(project, relativePath) };
  } catch {
    return undefined;
  }
}

export async function resolveWorkspacePath(
  config: ServerConfig,
  projectId: string,
  relativePath: string,
): Promise<{ project: Project; absolutePath: string; realFile?: string }> {
  const project = configuredProject(config, projectId);
  if (!project) {
    throw new Error("未知项目");
  }
  const rootStat = await fs.stat(project.path).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    throw new Error("未知项目");
  }
  const absolutePath = lexicalWorkspacePath(project, relativePath);

  const realRoot = await fs.realpath(project.path);
  let ancestor = absolutePath;
  let exact = true;
  while (true) {
    try { ancestor = await fs.realpath(ancestor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      exact = false;
      // A dangling symlink resolves with ENOENT, but writing through it would
      // create the file at its target outside the project. Check the missing
      // path itself before climbing to an existing ancestor.
      const entry = await fs.lstat(ancestor).catch(() => undefined);
      if (entry?.isSymbolicLink()) throw new Error("符号链接指向项目目录之外");
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  const realRelative = path.relative(realRoot, ancestor);
  if (realRelative === ".." || realRelative.startsWith(".." + path.sep) || path.isAbsolute(realRelative)) throw new Error("符号链接指向项目目录之外");
  return { project, absolutePath, realFile: exact ? ancestor : undefined };
}

function toPortablePath(value: string): string {
  return value.split(path.sep).join("/");
}

function uniquePortablePaths(paths: string[]): string[] {
  return [...new Set(paths.map((item) => item.replaceAll("\\", "/").trim()).filter(Boolean))];
}

async function resolveCurrentHunk(projectPath: string, gitPath: string, source: DiffSource, hunkIndex: number): Promise<{ patch: string }> {
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
    throw new Error("非法 hunk 序号");
  }
  return rustWorkspaceDiff({ kind: "patch", root: projectPath, path: gitPath, source, index: hunkIndex });
}

async function applyPatch(projectPath: string, patch: string, args: string[]): Promise<void> {
  const result = await execa("git", ["apply", ...args], {
    cwd: projectPath,
    input: patch,
    reject: false,
    maxBuffer: 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout || "应用 hunk 失败，可能 diff 已变化");
  }
}
