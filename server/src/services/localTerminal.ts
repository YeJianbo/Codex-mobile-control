import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type { Writable } from "node:stream";
import path from "node:path";
import { nanoid } from "nanoid";
import { spawn as spawnPty, type IPty as PtyProcess } from "node-pty";
import type { GatewayEvent, ServerConfig, TerminalCommandHistory } from "../types.js";
import type { EventHub } from "./eventHub.js";
import { listProjects } from "./projects.js";

const maxCommandLength = 2000;
const maxRuntimeMs = 10 * 60 * 1000;
const defaultTerminalCols = 100;
const defaultTerminalRows = 28;
// DesktopControl runs on two slots; the interactive terminal shares that budget.
const defaultMaxCommandSessions = 8;
const defaultMaxInteractiveSessions = 2;
const defaultInteractiveIdleMs = 10 * 60 * 1000;

type TerminalSession = {
  commandId: string;
  threadId: string;
  child: LocalTerminalProcess;
  timeout: NodeJS.Timeout;
  stopping: boolean;
};

type LocalTerminalProcess = ChildProcessByStdio<null, Readable, Readable>;
type InteractiveTerminalSession = {
  sessionId: string;
  threadId: string;
  child: PtyProcess;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  stopping: boolean;
  writeReadyAt: number;
  idleTimer?: NodeJS.Timeout;
  pendingWrites: NodeJS.Timeout[];
};

export type LocalTerminalOptions = {
  maxCommandSessions?: number;
  maxInteractiveSessions?: number;
  interactiveIdleMs?: number;
};

export class LocalTerminal {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly interactiveSessions = new Map<string, InteractiveTerminalSession>();
  private closing = false;
  private readonly maxCommandSessions: number;
  private readonly maxInteractiveSessions: number;
  private readonly interactiveIdleMs: number;

  constructor(
    private readonly config: ServerConfig,
    private readonly hub: EventHub,
    options: LocalTerminalOptions = {},
  ) {
    this.maxCommandSessions = options.maxCommandSessions ?? defaultMaxCommandSessions;
    this.maxInteractiveSessions = options.maxInteractiveSessions ?? defaultMaxInteractiveSessions;
    this.interactiveIdleMs = options.interactiveIdleMs ?? defaultInteractiveIdleMs;
  }

  /** Slot observability for lifecycle tests and diagnostics. */
  get counts(): { commands: number; interactive: number } {
    return { commands: this.sessions.size, interactive: this.interactiveSessions.size };
  }

  async runCommand(projectId: string, command: string): Promise<{ commandId: string; threadId: string; cwd: string; command: string }> {
    const normalizedCommand = command.trim();
    if (!normalizedCommand) {
      throw new Error("命令不能为空");
    }
    if (normalizedCommand.length > maxCommandLength) {
      throw new Error("命令过长");
    }
    if (this.closing) {
      throw new Error("网关正在关闭，终端命令不可用");
    }
    if (this.sessions.size >= this.maxCommandSessions) {
      throw new Error(`并发终端命令已达上限（${this.maxCommandSessions}），请等待现有命令结束`);
    }

    const projects = await listProjects(this.config);
    const project = projects.find((item) => item.id === projectId);
    if (!project) {
      throw new Error("未知项目");
    }

    const commandId = nanoid(10);
    const threadId = `terminal:${commandId}`;
    const cwd = path.resolve(project.path);

    this.publishTerminalOutput({
      threadId,
      commandId,
      cwd,
      command: normalizedCommand,
      stream: "stdout",
      text: `PS ${cwd}> ${normalizedCommand}\n`,
      status: "running",
    });

    const child = spawnShellCommand(normalizedCommand, cwd);
    const timeout = setTimeout(() => {
      const session = this.sessions.get(commandId);
      if (session) {
        session.stopping = true;
      }
      stopChildProcess(child);
      this.publishTerminalOutput({
        threadId,
        commandId,
        stream: "stderr",
        text: `\n[命令超过 ${Math.round(maxRuntimeMs / 1000)} 秒，已终止]\n`,
        status: "timeout",
      });
    }, maxRuntimeMs);

    const session: TerminalSession = {
      commandId,
      threadId,
      child,
      timeout,
      stopping: false,
    };
    this.sessions.set(commandId, session);

    child.stdout.on("data", (chunk) => {
      this.publishTerminalOutput({ threadId, commandId, stream: "stdout", text: chunk.toString(), status: "running" });
    });

    child.stderr.on("data", (chunk) => {
      this.publishTerminalOutput({ threadId, commandId, stream: "stderr", text: chunk.toString(), status: "running" });
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      this.sessions.delete(commandId);
      this.publishTerminalOutput({ threadId, commandId, stream: "stderr", text: `\n[启动失败] ${error.message}\n`, status: "error" });
    });

    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      this.sessions.delete(commandId);
      const suffix = session.stopping ? "stopped" : signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
      this.publishTerminalOutput({
        threadId,
        commandId,
        stream: "stdout",
        text: `\n[${suffix}]\n`,
        status: session.stopping ? "stopped" : code === 0 ? "completed" : "error",
      });
    });

    return { commandId, threadId, cwd, command: normalizedCommand };
  }

  stopCommand(commandId: string): { ok: true; commandId: string; threadId: string } {
    const session = this.sessions.get(commandId);
    if (!session) {
      // An already finished command has reached its goal state; a repeated stop
      // must answer with the same receipt instead of an error.
      return { ok: true, commandId, threadId: `terminal:${commandId}` };
    }
    if (session.stopping) {
      return { ok: true, commandId: session.commandId, threadId: session.threadId };
    }
    session.stopping = true;
    stopChildProcess(session.child);
    this.publishTerminalOutput({
      threadId: session.threadId,
      commandId: session.commandId,
      stream: "stderr",
      text: "\n[已请求停止命令]\n",
      status: "stopped",
    });
    return { ok: true, commandId: session.commandId, threadId: session.threadId };
  }

  async startInteractiveSession(
    projectId: string,
    size?: { cols?: number; rows?: number },
  ): Promise<{ sessionId: string; threadId: string; cwd: string; shell: string; cols: number; rows: number; backend: "pty" }> {
    if (this.closing) {
      throw new Error("网关正在关闭，终端会话不可用");
    }
    if (this.interactiveSessions.size >= this.maxInteractiveSessions) {
      throw new Error(`交互式终端会话已达上限（${this.maxInteractiveSessions}），请先结束现有会话`);
    }
    const projects = await listProjects(this.config);
    const project = projects.find((item) => item.id === projectId);
    if (!project) {
      throw new Error("未知项目");
    }

    const sessionId = nanoid(10);
    const threadId = `terminal:${sessionId}`;
    const cwd = path.resolve(project.path);
    const shell = shellName();
    const cols = sanitizeTerminalCols(size?.cols);
    const rows = sanitizeTerminalRows(size?.rows);
    const child = spawnInteractiveShell(cwd, { cols, rows });
    const session: InteractiveTerminalSession = {
      sessionId,
      threadId,
      child,
      cwd,
      shell,
      cols,
      rows,
      stopping: false,
      writeReadyAt: 0,
      pendingWrites: [],
    };
    // A concurrent close during the async project lookup must not leak this PTY.
    if (this.closing) {
      stopPtyProcess(child);
      throw new Error("网关正在关闭，终端会话不可用");
    }
    this.interactiveSessions.set(sessionId, session);
    this.armIdleTimer(session);

    this.publishTerminalOutput({
      threadId,
      commandId: sessionId,
      cwd,
      command: `${shell} · PTY 交互式会话`,
      stream: "stdout",
      text: `\n[已启动 PTY ${shell} 会话 ${cols}x${rows}]\n`,
      status: "running",
    });

    child.onData((chunk) => {
      this.rescheduleIdleTimer(session);
      this.publishTerminalOutput({ threadId, commandId: sessionId, stream: "stdout", text: chunk, status: "running" });
    });
    child.onExit(({ exitCode, signal }) => {
      this.releaseInteractiveSession(sessionId);
      const suffix = session.stopping ? "stopped" : signal ? `signal ${signal}` : `exit ${exitCode ?? "unknown"}`;
      this.publishTerminalOutput({
        threadId,
        commandId: sessionId,
        stream: "stdout",
        text: `\n[session ${suffix}]\n`,
        status: session.stopping ? "stopped" : exitCode === 0 ? "completed" : "error",
      });
    });

    return { sessionId, threadId, cwd, shell, cols, rows, backend: "pty" };
  }

  writeInteractiveSession(sessionId: string, text: string, appendNewline = true): { ok: true; sessionId: string; threadId: string } {
    const session = this.interactiveSessions.get(sessionId);
    if (!session) {
      throw new Error("交互式终端会话不存在或已结束");
    }
    const input = appendNewline ? normalizeInteractiveLineInput(text) : text;
    const delayMs = Math.max(0, session.writeReadyAt - Date.now());
    if (delayMs > 0) {
      // Delayed input must be cancelable, or a Ctrl+C sent right before a stop
      // would still land on the dying PTY.
      const timer = setTimeout(() => {
        session.pendingWrites = session.pendingWrites.filter((pending) => pending !== timer);
        try {
          session.child.write(input);
        } catch {
          // The PTY died between scheduling and delivery; the exit event reports it.
        }
      }, delayMs);
      timer.unref?.();
      session.pendingWrites.push(timer);
    } else {
      try {
        session.child.write(input);
      } catch {
        // Same as above: a stopped session must not crash on a late write.
      }
    }
    this.rescheduleIdleTimer(session);
    if (!appendNewline && text.includes("\u0003")) {
      session.writeReadyAt = Date.now() + 250;
    }
    return { ok: true, sessionId: session.sessionId, threadId: session.threadId };
  }

  resizeInteractiveSession(
    sessionId: string,
    size: { cols?: number; rows?: number },
  ): { ok: true; sessionId: string; threadId: string; cols: number; rows: number } {
    const session = this.interactiveSessions.get(sessionId);
    if (!session) {
      throw new Error("交互式终端会话不存在或已结束");
    }
    const cols = sanitizeTerminalCols(size.cols ?? session.cols);
    const rows = sanitizeTerminalRows(size.rows ?? session.rows);
    if (session.cols === cols && session.rows === rows) {
      return { ok: true, sessionId: session.sessionId, threadId: session.threadId, cols, rows };
    }
    session.child.resize(cols, rows);
    session.cols = cols;
    session.rows = rows;
    this.rescheduleIdleTimer(session);
    this.publishTerminalOutput({
      threadId: session.threadId,
      commandId: session.sessionId,
      stream: "stdout",
      text: `\n[terminal resized to ${cols}x${rows}]\n`,
      status: "running",
    });
    return { ok: true, sessionId: session.sessionId, threadId: session.threadId, cols, rows };
  }

  stopInteractiveSession(sessionId: string): { ok: true; sessionId: string; threadId: string } {
    const session = this.interactiveSessions.get(sessionId);
    if (!session) {
      // An already ended session has reached its goal state; repeated stops
      // answer with the same receipt instead of an error.
      return { ok: true, sessionId, threadId: `terminal:${sessionId}` };
    }
    if (session.stopping) {
      return { ok: true, sessionId: session.sessionId, threadId: session.threadId };
    }
    session.stopping = true;
    stopPtyProcess(session.child);
    this.publishTerminalOutput({
      threadId: session.threadId,
      commandId: session.sessionId,
      stream: "stderr",
      text: "\n[已请求停止交互式会话]\n",
      status: "stopped",
    });
    return { ok: true, sessionId: session.sessionId, threadId: session.threadId };
  }

  /** Tear every terminal down on the Fastify close lifecycle. Safe to call twice. */
  close(): void {
    this.closing = true;
    for (const commandId of [...this.sessions.keys()]) {
      const session = this.sessions.get(commandId);
      if (!session) continue;
      session.stopping = true;
      clearTimeout(session.timeout);
      stopChildProcess(session.child);
      this.sessions.delete(commandId);
      this.publishTerminalOutput({
        threadId: session.threadId,
        commandId,
        stream: "stderr",
        text: "\n[网关关闭，命令已终止]\n",
        status: "stopped",
      });
    }
    for (const sessionId of [...this.interactiveSessions.keys()]) {
      const session = this.interactiveSessions.get(sessionId);
      if (!session) continue;
      session.stopping = true;
      stopPtyProcess(session.child);
      this.releaseInteractiveSession(sessionId);
      this.publishTerminalOutput({
        threadId: session.threadId,
        commandId: sessionId,
        stream: "stderr",
        text: "\n[网关关闭，终端会话已结束]\n",
        status: "stopped",
      });
    }
  }

  private armIdleTimer(session: InteractiveTerminalSession): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.reclaimIdleSession(session), this.interactiveIdleMs);
    session.idleTimer.unref?.();
  }

  private rescheduleIdleTimer(session: InteractiveTerminalSession): void {
    if (this.interactiveSessions.has(session.sessionId)) this.armIdleTimer(session);
  }

  private reclaimIdleSession(session: InteractiveTerminalSession): void {
    if (!this.interactiveSessions.has(session.sessionId) || session.stopping) return;
    session.stopping = true;
    stopPtyProcess(session.child);
    this.releaseInteractiveSession(session.sessionId);
    this.publishTerminalOutput({
      threadId: session.threadId,
      commandId: session.sessionId,
      stream: "stderr",
      text: `\n[会话空闲超过 ${Math.round(this.interactiveIdleMs / 1000)} 秒，已回收]\n`,
      status: "stopped",
    });
  }

  /** Cancel delayed input, clear timers and drop the slot; the PTY exit publishes the receipt. */
  private releaseInteractiveSession(sessionId: string): void {
    const session = this.interactiveSessions.get(sessionId);
    if (!session) return;
    clearTimeout(session.idleTimer);
    for (const pending of session.pendingWrites) clearTimeout(pending);
    session.pendingWrites = [];
    this.interactiveSessions.delete(sessionId);
  }

  private publishTerminalOutput(input: {
    threadId: string;
    commandId: string;
    stream: "stdout" | "stderr";
    text: string;
    status: TerminalCommandHistory["status"];
    cwd?: string;
    command?: string;
  }): void {
    this.hub.publish({
      type: "terminal.output",
      threadId: input.threadId,
      commandId: input.commandId,
      stream: input.stream,
      text: input.text,
      status: input.status,
      cwd: input.cwd,
      command: input.command,
      createdAt: new Date().toISOString(),
    } satisfies GatewayEvent);
  }
}

function spawnShellCommand(command: string, cwd: string): LocalTerminalProcess {
  if (process.platform === "win32") {
    return spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command], {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  return spawn("sh", ["-lc", command], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function spawnInteractiveShell(cwd: string, size: { cols: number; rows: number }): PtyProcess {
  if (process.platform === "win32") {
    return spawnPty("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-NoExit",
      "-Command",
      "Remove-Module PSReadLine -ErrorAction SilentlyContinue",
    ], {
      cwd,
      name: "xterm-256color",
      cols: size.cols,
      rows: size.rows,
      env: interactiveShellEnv(),
    });
  }

  return spawnPty(process.env.SHELL || "sh", [], {
    cwd,
    name: "xterm-256color",
    cols: size.cols,
    rows: size.rows,
    env: interactiveShellEnv(),
  });
}

function shellName(): string {
  if (process.platform === "win32") {
    return "PowerShell";
  }
  return path.basename(process.env.SHELL || "sh");
}

function stopChildProcess(child: LocalTerminalProcess): void {
  if (child.exitCode !== null || child.killed) {
    return;
  }

  if (process.platform === "win32" && child.pid) {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", () => child.kill());
    return;
  }

  child.kill("SIGTERM");
}

/** Reclaim the whole shell tree behind a PTY, not only the direct child. */
function stopPtyProcess(child: PtyProcess): void {
  try {
    if (process.platform === "win32" && child.pid) {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => child.kill());
      return;
    }
  } catch {
    // Fall through to the direct kill below.
  }
  child.kill();
}

function normalizeInteractiveLineInput(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.endsWith("\n")) {
    return normalized.slice(0, -1).replace(/\n/g, "\r") + "\r";
  }
  return normalized.replace(/\n/g, "\r") + "\r";
}

function sanitizeTerminalCols(value: number | undefined): number {
  const fallback = defaultTerminalCols;
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(240, Math.max(20, Math.round(value ?? fallback)));
}

function sanitizeTerminalRows(value: number | undefined): number {
  const fallback = defaultTerminalRows;
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(80, Math.max(5, Math.round(value ?? fallback)));
}

function interactiveShellEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TERM: process.env.TERM || "xterm-256color",
    COLORTERM: process.env.COLORTERM || "truecolor",
    SystemRoot: process.env.SystemRoot,
  };
}
