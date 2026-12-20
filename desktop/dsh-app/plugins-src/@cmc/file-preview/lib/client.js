// @cmc/file-preview — built from plugins-src/@cmc/file-preview/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/file-preview",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins-src/@cmc/file-preview/src/client.tsx
var client_exports = {};
__export(client_exports, {
  __cmcFilePreview: () => __cmcFilePreview,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);

// host-bus.ts
var HostBus = class {
  interactions;
  sessionTail;
  seq = 0;
  pending = /* @__PURE__ */ new Map();
  panels = /* @__PURE__ */ new Map();
  emit(name, detail) {
    return !window.dispatchEvent(new CustomEvent(name, { detail, cancelable: name === "cmc:open-session" }));
  }
  routePanel = (event) => {
    const handlers = this.panels.get(event.detail?.kind);
    if (handlers) for (const handler of [...handlers]) handler(event);
  };
  onPanel(kinds, handler) {
    if (!this.panels.size) window.addEventListener("cmc:open-panel", this.routePanel);
    for (const kind of kinds) {
      const group = this.panels.get(kind) ?? /* @__PURE__ */ new Set();
      group.add(handler);
      this.panels.set(kind, group);
    }
    return () => {
      for (const kind of kinds) {
        const group = this.panels.get(kind);
        if (group?.delete(handler) && !group.size) this.panels.delete(kind);
      }
      if (!this.panels.size) window.removeEventListener("cmc:open-panel", this.routePanel);
    };
  }
  requestWithAck(name, payload, timeoutMs) {
    const sync = name === "cmc:open-file-preview";
    const key = JSON.stringify([name, payload]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const requestId = "cmc-" + Date.now() + "-" + ++this.seq;
    const ackName = `${name}-ack`;
    let done = false, result = null, timer;
    let complete;
    const promise = sync ? void 0 : new Promise((resolve) => {
      complete = resolve;
    });
    if (promise) this.pending.set(key, promise);
    const finish = (ack) => {
      if (done) return;
      done = true;
      result = ack;
      clearTimeout(timer);
      window.removeEventListener(ackName, onAck);
      this.pending.delete(key);
      complete?.(ack);
    };
    const onAck = ({ detail }) => {
      if (detail?.requestId !== requestId) return;
      if ("sessionId" in payload && detail.sessionId && detail.sessionId !== payload.sessionId) return;
      if ("harness" in payload && payload.harness && detail.harness && detail.harness !== payload.harness) return;
      finish(detail);
    };
    try {
      window.addEventListener(ackName, onAck);
      if (!sync) timer = setTimeout(() => finish(null), timeoutMs);
      window.dispatchEvent(new CustomEvent(name, { detail: { ...payload, requestId } }));
    } catch {
      finish(null);
    }
    if (sync) finish(null);
    return promise ?? result;
  }
};
function hostBus() {
  return window.__cmcHost ??= new HostBus();
}

// plugins-src/@cmc/file-preview/src/client.tsx
var OPEN_EVENT = "cmc:open-file-preview";
var ACK_EVENT = "cmc:open-file-preview-ack";
var FILE_ADDRESS_PREFIX = "dsh-resource://file/";
function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(/%3A/gi, ":");
}
function encodePath(path) {
  return path.split("/").map(encodeSegment).join("/");
}
function sessionFileAddress(sessionId, path) {
  const normalized = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`;
}
function isWindowsStylePath(value) {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith("\\\\");
}
function isAbsoluteWorkspacePath(path) {
  return path.startsWith("/") || isWindowsStylePath(path);
}
function resolveWorkspacePath(cwd, path) {
  if (isAbsoluteWorkspacePath(path)) return path;
  if (cwd === void 0 || cwd === "") return path;
  const separator = isWindowsStylePath(cwd) && cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[/\\]+$/, "")}${separator}${path.replace(/^(?:\.?[/\\])+/, "")}`;
}
function fileAddressFor(sessionId, cwd, path) {
  const normalized = path.replace(/\\/g, "/");
  if (!isAbsoluteWorkspacePath(normalized)) return sessionFileAddress(sessionId, normalized);
  const root = cwd === void 0 ? "" : cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (root !== "" && normalized === root) return sessionFileAddress(sessionId, "");
  if (root !== "" && normalized.startsWith(`${root}/`)) return sessionFileAddress(sessionId, normalized.slice(root.length + 1));
  return sessionFileAddress(sessionId, normalized);
}
function validPreviewPath(path) {
  return typeof path === "string" && path.length > 0 && path.length <= 1024 && !path.includes("\0") && !path.replace(/\\/g, "/").split("/").includes("..");
}
var FILE_ACTIONS_ATTR = "data-cmc-file-actions";
function normalizeAbsolutePath(path) {
  if (typeof path !== "string") return void 0;
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
  if (!normalized || normalized.length > 2048 || normalized.includes("\0")) return void 0;
  if (normalized.split("/").includes("..")) return void 0;
  return normalized;
}
function resolveProjectForPath(projects, absolutePath) {
  const normalized = normalizeAbsolutePath(absolutePath);
  if (!normalized || !Array.isArray(projects)) return void 0;
  let best;
  for (const entry of projects) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, path } = entry;
    if (typeof id !== "string" || !id || typeof path !== "string" || !path) continue;
    const base = normalizeAbsolutePath(path)?.replace(/\/+$/, "");
    if (!base) continue;
    const lowerPath = normalized.toLowerCase();
    const lowerBase = base.toLowerCase();
    if (lowerPath === lowerBase || !lowerPath.startsWith(`${lowerBase}/`)) continue;
    if (best && base.length <= best.base.length) continue;
    const relPath = normalized.slice(base.length + 1);
    if (!validPreviewPath(relPath)) continue;
    best = { projectId: id, relPath, base };
  }
  return best ? { projectId: best.projectId, relPath: best.relPath } : void 0;
}
function projectFileTarget(projectId, relPath) {
  return `/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(relPath)}`;
}
function projectDiffTarget(projectId) {
  return `/api/projects/${encodeURIComponent(projectId)}/diff`;
}
function projectFileDiffTarget(projectId, relPath) {
  return `${projectDiffTarget(projectId)}/file?path=${encodeURIComponent(relPath)}`;
}
function projectFileDiffActionTarget(projectId, relPath, action) {
  return `${projectDiffTarget(projectId)}/file/${action}?path=${encodeURIComponent(relPath)}`;
}
function gatewayBridge() {
  try {
    const bridge = window.dshChat;
    return bridge && typeof bridge.api === "function" ? bridge : void 0;
  } catch {
    return void 0;
  }
}
async function gatewayApi(method, target, body) {
  const bridge = gatewayBridge();
  if (!bridge) throw new Error("\u7F51\u5173\u8FDE\u63A5\u4E0D\u53EF\u7528");
  return body === void 0 ? bridge.api(method, target) : bridge.api(method, target, body);
}
function errorText(error) {
  return error instanceof Error && error.message ? error.message : String(error || "\u64CD\u4F5C\u5931\u8D25");
}
function createFileActionsToolbar(absolutePath) {
  const root = document.createElement("div");
  root.setAttribute(FILE_ACTIONS_ATTR, "");
  root.dataset.cmcFileActionsFor = absolutePath;
  root.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:6px 10px;font-size:12px;border-top:1px solid rgba(127,127,127,0.25)";
  const makeButton = (text) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.style.cssText = "padding:2px 8px;border-radius:6px;border:1px solid rgba(127,127,127,0.45);background:transparent;color:inherit;cursor:pointer";
    return button;
  };
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;align-items:center";
  const editBtn = makeButton("\u7F16\u8F91");
  const saveBtn = makeButton("\u4FDD\u5B58");
  const diffBtn = makeButton("\u67E5\u770B\u5DEE\u5F02");
  const acceptBtn = makeButton("\u63A5\u53D7");
  const revertBtn = makeButton("\u56DE\u6EDA");
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  status.style.cssText = "opacity:0.85";
  for (const node of [editBtn, saveBtn, diffBtn, acceptBtn, revertBtn, status]) bar.appendChild(node);
  const confirmRow = document.createElement("div");
  confirmRow.style.cssText = "display:none;gap:6px;align-items:center;flex-wrap:wrap";
  const confirmText = document.createElement("span");
  confirmText.textContent = "\u56DE\u6EDA\u5C06\u8FD8\u539F\u6B64\u6587\u4EF6\uFF0C\u786E\u5B9A\u7EE7\u7EED\u5417\uFF1F";
  const confirmBtn = makeButton("\u786E\u8BA4\u56DE\u6EDA");
  const cancelBtn = makeButton("\u53D6\u6D88");
  for (const node of [confirmText, confirmBtn, cancelBtn]) confirmRow.appendChild(node);
  const editor = document.createElement("textarea");
  editor.rows = 10;
  editor.spellcheck = false;
  editor.style.cssText = "display:none;width:100%;box-sizing:border-box;min-height:160px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.5;padding:8px;resize:vertical";
  const diffWrap = document.createElement("div");
  diffWrap.style.cssText = "display:none;flex-direction:column;gap:6px";
  const diffModes = document.createElement("div");
  diffModes.style.cssText = "display:flex;gap:6px";
  const fileDiffBtn = makeButton("\u6B64\u6587\u4EF6");
  const projectDiffBtn = makeButton("\u5168\u90E8\u9879\u76EE");
  diffModes.appendChild(fileDiffBtn);
  diffModes.appendChild(projectDiffBtn);
  const diffView = document.createElement("pre");
  diffView.style.cssText = "margin:0;max-height:320px;overflow:auto;padding:8px;font-size:12px;line-height:1.5;background:rgba(127,127,127,0.12);white-space:pre";
  diffWrap.appendChild(diffModes);
  diffWrap.appendChild(diffView);
  root.appendChild(bar);
  root.appendChild(confirmRow);
  root.appendChild(editor);
  root.appendChild(diffWrap);
  let busy = false;
  let loadedContent = null;
  let resolved = null;
  let diffMode = "file";
  const setStatus = (text) => {
    status.textContent = text;
  };
  const refreshDisabled = () => {
    editBtn.disabled = busy;
    diffBtn.disabled = busy;
    acceptBtn.disabled = busy;
    revertBtn.disabled = busy;
    confirmBtn.disabled = busy;
    fileDiffBtn.disabled = busy;
    projectDiffBtn.disabled = busy;
    saveBtn.disabled = busy || loadedContent === null || editor.value === loadedContent;
  };
  const refreshDiffModes = () => {
    fileDiffBtn.setAttribute("aria-pressed", diffMode === "file" ? "true" : "false");
    projectDiffBtn.setAttribute("aria-pressed", diffMode === "project" ? "true" : "false");
  };
  const resolveProject = async () => {
    if (resolved) return resolved;
    const data = await gatewayApi("GET", "/api/projects");
    const list = Array.isArray(data?.projects) ? data.projects : [];
    const found = resolveProjectForPath(list, absolutePath);
    if (!found) throw new Error("\u6B64\u6587\u4EF6\u4E0D\u5728\u5DF2\u6388\u6743\u7684\u9879\u76EE\u4E2D\uFF0C\u8BF7\u5728\u7535\u8111\u7F51\u5173\u6DFB\u52A0\u5BF9\u5E94\u76EE\u5F55\u540E\u91CD\u8BD5");
    resolved = found;
    return found;
  };
  const readCurrentContent = async () => {
    const project = await resolveProject();
    const data = await gatewayApi("GET", projectFileTarget(project.projectId, project.relPath));
    if (typeof data?.content !== "string") throw new Error("\u6B64\u6587\u4EF6\u4E0D\u662F\u53EF\u7F16\u8F91\u7684\u6587\u672C\u6587\u4EF6");
    return data.content;
  };
  const run = async (operation) => {
    if (busy) return;
    busy = true;
    refreshDisabled();
    try {
      const message = await operation();
      if (message) setStatus(message);
    } catch (error) {
      setStatus(errorText(error));
    } finally {
      busy = false;
      refreshDisabled();
    }
  };
  const loadDiff = async () => {
    const project = await resolveProject();
    if (diffMode === "project") {
      const data2 = await gatewayApi("GET", projectDiffTarget(project.projectId));
      const stat = typeof data2?.stat === "string" ? data2.stat : "";
      const diff2 = typeof data2?.diff === "string" ? data2.diff : "";
      diffView.textContent = [stat, diff2].filter(Boolean).join("\n") || "\u9879\u76EE\u6CA1\u6709\u672A\u63D0\u4EA4\u7684\u6539\u52A8";
      return "\u5DF2\u8F7D\u5165\u9879\u76EE\u5DEE\u5F02";
    }
    const data = await gatewayApi("GET", projectFileDiffTarget(project.projectId, project.relPath));
    const diff = typeof data?.diff === "string" ? data.diff : "";
    diffView.textContent = diff || "\u6B64\u6587\u4EF6\u6CA1\u6709\u672A\u63D0\u4EA4\u7684\u6539\u52A8";
    return "\u5DF2\u8F7D\u5165\u6B64\u6587\u4EF6\u5DEE\u5F02";
  };
  const refreshDraftAfterDiskChange = async () => {
    if (loadedContent === null || editor.value !== loadedContent) return;
    try {
      const content = await readCurrentContent();
      loadedContent = content;
      editor.value = content;
    } catch {
    }
  };
  editor.addEventListener("input", refreshDisabled);
  editBtn.addEventListener("click", () => {
    void run(async () => {
      if (loadedContent !== null) {
        editor.style.display = editor.style.display === "none" ? "block" : "none";
        return editor.style.display === "block" ? "\u7EE7\u7EED\u7F16\u8F91\u672A\u4FDD\u5B58\u7684\u5185\u5BB9" : "\u5DF2\u6536\u8D77\u7F16\u8F91\u5668";
      }
      const content = await readCurrentContent();
      loadedContent = content;
      editor.value = content;
      editor.style.display = "block";
      return "\u5DF2\u8F7D\u5165\u6587\u4EF6\u5185\u5BB9";
    });
  });
  saveBtn.addEventListener("click", () => {
    void run(async () => {
      if (loadedContent === null) throw new Error("\u8BF7\u5148\u70B9\u51FB\u7F16\u8F91\u8F7D\u5165\u6587\u4EF6");
      const content = editor.value;
      if (content.length > 1024 * 1024) throw new Error("\u6587\u4EF6\u5185\u5BB9\u8FC7\u5927\uFF0C\u65E0\u6CD5\u4FDD\u5B58");
      if (content === loadedContent) return "\u6CA1\u6709\u672A\u4FDD\u5B58\u7684\u4FEE\u6539";
      const project = await resolveProject();
      await gatewayApi("PUT", projectFileTarget(project.projectId, project.relPath), { content });
      loadedContent = content;
      return "\u5DF2\u4FDD\u5B58";
    });
  });
  diffBtn.addEventListener("click", () => {
    void run(async () => {
      if (diffWrap.style.display !== "none") {
        diffWrap.style.display = "none";
        return "\u5DF2\u6536\u8D77\u5DEE\u5F02";
      }
      const message = await loadDiff();
      diffWrap.style.display = "flex";
      return message;
    });
  });
  fileDiffBtn.addEventListener("click", () => {
    void run(async () => {
      diffMode = "file";
      refreshDiffModes();
      const message = await loadDiff();
      diffWrap.style.display = "flex";
      return message;
    });
  });
  projectDiffBtn.addEventListener("click", () => {
    void run(async () => {
      diffMode = "project";
      refreshDiffModes();
      const message = await loadDiff();
      diffWrap.style.display = "flex";
      return message;
    });
  });
  acceptBtn.addEventListener("click", () => {
    void run(async () => {
      const project = await resolveProject();
      await gatewayApi("POST", projectFileDiffActionTarget(project.projectId, project.relPath, "accept"), {});
      await refreshDraftAfterDiskChange();
      if (diffWrap.style.display !== "none") await loadDiff();
      return "\u5DF2\u63A5\u53D7\u6B64\u6587\u4EF6\u7684\u6539\u52A8";
    });
  });
  revertBtn.addEventListener("click", () => {
    confirmRow.style.display = "flex";
    setStatus("\u7B49\u5F85\u786E\u8BA4\u56DE\u6EDA");
    try {
      confirmBtn.focus();
    } catch {
    }
  });
  cancelBtn.addEventListener("click", () => {
    confirmRow.style.display = "none";
    setStatus("");
  });
  confirmBtn.addEventListener("click", () => {
    void run(async () => {
      const project = await resolveProject();
      await gatewayApi("POST", projectFileDiffActionTarget(project.projectId, project.relPath, "revert"), {});
      confirmRow.style.display = "none";
      await refreshDraftAfterDiskChange();
      if (diffWrap.style.display !== "none") await loadDiff();
      return "\u5DF2\u56DE\u6EDA\u6B64\u6587\u4EF6";
    });
  });
  refreshDisabled();
  refreshDiffModes();
  return root;
}
function installFileActionsToolbar() {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined" || !document.documentElement || typeof document.querySelectorAll !== "function") return () => {
  };
  const scan = () => {
    document.querySelectorAll("[data-textpreview-path]").forEach((label) => {
      const rootEl = label.closest?.("[data-textpreview-url]");
      const state = rootEl?.dataset?.textpreviewState;
      if (state && state !== "text") return;
      const absolutePath = normalizeAbsolutePath(label.getAttribute?.("title") || label.textContent || "");
      if (!absolutePath || !validPreviewPath(absolutePath)) return;
      const header = label.parentElement;
      if (!header || !header.dataset) return;
      if (header.dataset.cmcFileActionsFor === absolutePath) return;
      const sibling = header.nextElementSibling;
      if (sibling?.dataset?.cmcFileActionsFor === absolutePath) {
        header.dataset.cmcFileActionsFor = absolutePath;
        return;
      }
      if (sibling && typeof sibling.hasAttribute === "function" && sibling.hasAttribute(FILE_ACTIONS_ATTR)) {
        try {
          sibling.remove();
        } catch {
        }
      }
      const toolbar = createFileActionsToolbar(absolutePath);
      header.dataset.cmcFileActionsFor = absolutePath;
      const headerAny = header;
      if (typeof headerAny.after === "function") headerAny.after(toolbar);
      else if (header.parentElement) header.parentElement.insertBefore(toolbar, header.nextSibling);
    });
  };
  let observer;
  let frame = 0;
  const scheduleScan = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      scan();
    });
  };
  try {
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-textpreview-state", "data-textpreview-path", "title"]
    });
  } catch {
    observer = void 0;
  }
  scan();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    try {
      observer?.disconnect();
    } catch {
    }
    document.querySelectorAll(`[${FILE_ACTIONS_ATTR}]`).forEach((el) => {
      const node = el;
      if (typeof node.remove === "function") node.remove();
    });
  };
}
function workingDirectoryOf(ctx, sessionId) {
  try {
    const value = ctx.sessions?.binding?.(sessionId)?.session?.projections?.faceOf("workingDirectory")?.getSnapshot?.();
    return typeof value === "string" && value ? value : void 0;
  } catch {
    return void 0;
  }
}
function apply(ctx) {
  const handler = (event) => {
    const detail = event.detail || {};
    const requestId = typeof detail.requestId === "string" ? detail.requestId : "";
    const ack = (ok, error) => {
      try {
        hostBus().emit(ACK_EVENT, { requestId, ok, ...error ? { error } : {} });
      } catch {
      }
    };
    if (!validPreviewPath(detail.path)) {
      ack(false, "invalid-path");
      return;
    }
    let sessionId;
    try {
      sessionId = ctx.sidebarRight?.mounted?.getSnapshot?.();
    } catch {
      sessionId = void 0;
    }
    if (typeof sessionId !== "string" || !sessionId) {
      ack(false, "no-mounted-session");
      return;
    }
    const cwdValue = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd;
    const cwd = typeof cwdValue === "string" && cwdValue ? cwdValue : void 0;
    const address = fileAddressFor(sessionId, cwd, resolveWorkspacePath(workingDirectoryOf(ctx, sessionId), detail.path));
    try {
      const line = detail.line;
      if (Number.isSafeInteger(line) && line >= 1) ctx.sidebarRight.openResource(address, { params: { line } });
      else ctx.sidebarRight.openResource(address);
    } catch (error) {
      ack(false, error instanceof Error ? error.message : String(error));
      return;
    }
    ack(true);
  };
  const register = () => {
    window.addEventListener(OPEN_EVENT, handler);
    const stopToolbar = installFileActionsToolbar();
    return () => {
      window.removeEventListener(OPEN_EVENT, handler);
      stopToolbar();
    };
  };
  if (typeof ctx.effect === "function") ctx.effect(register, "@cmc/file-preview: native preview relay");
  else register();
}
var inject = ["sidebarRight", "sessions"];
var __cmcFilePreview = {
  OPEN_EVENT,
  ACK_EVENT,
  FILE_ACTIONS_ATTR,
  sessionFileAddress,
  resolveWorkspacePath,
  fileAddressFor,
  validPreviewPath,
  normalizeAbsolutePath,
  resolveProjectForPath,
  projectFileTarget,
  projectDiffTarget,
  projectFileDiffTarget,
  projectFileDiffActionTarget,
  installFileActionsToolbar,
  apply
};

		return module.exports;
	}
});
