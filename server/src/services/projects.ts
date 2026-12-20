import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { Project, ProjectRoot, ServerConfig, ThreadRecord } from "../types.js";
import { updateServerConfig } from "./configStore.js";
import { rustRead } from "./rustRead.js";

export function canonicalProjectPath(value: string): string {
  if (process.platform === 'win32') {
    if (value.startsWith('\\\\?\\UNC\\')) value = '\\\\' + value.slice(8);
    else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  }
  return path.resolve(value);
}

function projectId(projectPath: string): string {
  return crypto.createHash("sha256").update(canonicalProjectPath(projectPath).toLowerCase()).digest("hex").slice(0, 16);
}

type ProjectRootIndex = {
  source: string[];
  snapshot: string[];
  roots: string[];
  byId: Map<string, { id: string; name: string; path: string }>;
};
const projectRootIndexes = new WeakMap<ServerConfig, ProjectRootIndex>();

function sameRootArray(source: readonly string[], snapshot: readonly string[]): boolean {
  if (source.length !== snapshot.length) return false;
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== snapshot[i]) return false;
  }
  return true;
}

function projectRootIndex(config: ServerConfig): ProjectRootIndex {
  const source = config.projectRoots;
  const cached = projectRootIndexes.get(config);
  if (cached && cached.source === source && sameRootArray(source, cached.snapshot)) return cached;
  const snapshot = source.slice();
  const roots = uniqueResolvedRoots(snapshot);
  const byId = new Map<string, { id: string; name: string; path: string }>();
  for (const root of roots) {
    const id = projectId(root);
    if (!byId.has(id)) byId.set(id, { id, name: path.basename(root), path: root });
  }
  const index = { source, snapshot, roots, byId };
  projectRootIndexes.set(config, index);
  return index;
}

export function projectRootPaths(config: ServerConfig): string[] {
  return projectRootIndex(config).roots.slice();
}

export function configuredProject(config: ServerConfig, projectIdValue: string): Project | undefined {
  const match = projectRootIndex(config).byId.get(projectIdValue);
  return match ? { id: match.id, name: match.name, path: match.path, trusted: true } : undefined;
}

/** 线程时间戳（毫秒）：数字按 epoch 秒/毫秒，字符串按 Date.parse；无效为 NaN。 */
function activityTimeMs(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : NaN;
  if (typeof value === "string" && value) return Date.parse(value);
  return NaN;
}

/**
 * 已读线程按规范路径分组的最近普通会话时间（ISO 字符串，键为规范化小写路径）。
 * 普通会话 = 没有 subagent 元数据的行——父子代理与 guardian 式行（只有空
 * subagent 元数据、无 parentThreadId）都带 subagent 元数据，一并排除；瞬时行
 *（ephemeral）不是可打开的普通会话，也不计入。时间取 updatedAt 与 createdAt
 * 中较新者（任一无效时用另一个，都无效则不计入）。供两个桌面本机边车
 *（codex/desktopLocalTransport 与 services/desktopLocalAgentTransport）的
 * projects() 共用，避免同一规则两处实现漂移。
 */
export function latestOrdinaryActivityByProject(threads: ThreadRecord[]): Map<string, string> {
  const latest = new Map<string, number>();
  for (const thread of threads) {
    if (thread.subagent || thread.ephemeral) continue;
    if (!thread.projectPath || !path.isAbsolute(thread.projectPath)) continue;
    const candidates = [activityTimeMs(thread.updatedAt), activityTimeMs(thread.createdAt)].filter(Number.isFinite);
    if (!candidates.length) continue;
    const at = Math.max(...candidates);
    const key = canonicalProjectPath(thread.projectPath).toLowerCase();
    if (at > (latest.get(key) ?? Number.NEGATIVE_INFINITY)) latest.set(key, at);
  }
  return new Map([...latest].map(([key, at]) => [key, new Date(at).toISOString()]));
}

export async function listProjects(config: ServerConfig): Promise<Project[]> {
  const roots = projectRootPaths(config);
  const projects = await rustRead<Project[]>("project_roots", { roots, kind: "projects" });
  if (!projects) throw Object.assign(new Error("项目列表暂不可用"), { statusCode: 503 });
  return projects;
}

export function listProjectRoots(config: ServerConfig): ProjectRoot[] {
  return projectRootPaths(config).map((root) => ({
    path: root,
    name: path.basename(root),
    exists: false,
  }));
}

export async function listProjectRootsWithStatus(config: ServerConfig): Promise<ProjectRoot[]> {
  const roots = projectRootPaths(config);
  const rows = await rustRead<ProjectRoot[]>("project_roots", { roots, kind: "roots" });
  if (!rows) throw Object.assign(new Error("项目目录暂不可用"), { statusCode: 503 });
  return rows;
}

export async function addProject(config: ServerConfig, projectPath: string, create = false): Promise<Project> {
  if(create){
    if(!path.isAbsolute(projectPath))throw new Error('请输入电脑上的完整项目路径');
    // A single new directory under an existing parent; never overwrite a project.
    await fs.mkdir(canonicalProjectPath(projectPath));
  }
  const root = await addProjectRoot(config, projectPath);
  return {
    id: projectId(root.path),
    name: root.name,
    path: root.path,
    trusted: true,
  };
}

export async function addProjectRoot(config: ServerConfig, projectPath: string): Promise<ProjectRoot> {
  const absolutePath = canonicalProjectPath(projectPath);
  const stat = await fs.stat(absolutePath);
  if (!stat.isDirectory()) {
    throw new Error("项目路径不是目录");
  }
  await updateServerConfig(config, draft => {
    if (!draft.projectRoots.some(root => canonicalProjectPath(root).toLowerCase() === absolutePath.toLowerCase())) {
      draft.projectRoots.push(absolutePath);
    }
  });
  return {
    name: path.basename(absolutePath),
    path: absolutePath,
    exists: true,
  };
}

export async function removeProjectRoot(config: ServerConfig, rootPath: string): Promise<ProjectRoot> {
  const absolutePath = path.resolve(rootPath);
  const existing = config.projectRoots.find((root) => path.resolve(root).toLowerCase() === absolutePath.toLowerCase());
  if (!existing) {
    throw new Error("项目根目录不存在");
  }
  await updateServerConfig(config, draft => {
    draft.projectRoots = draft.projectRoots.filter(root => path.resolve(root).toLowerCase() !== absolutePath.toLowerCase());
  });
  const stat = await fs.stat(absolutePath).catch(() => null);
  return {
    path: absolutePath,
    name: path.basename(absolutePath),
    exists: Boolean(stat?.isDirectory()),
  };
}

function uniqueResolvedRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    const absolutePath = canonicalProjectPath(root);
    const key = absolutePath.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(absolutePath);
    }
  }
  return result;
}
