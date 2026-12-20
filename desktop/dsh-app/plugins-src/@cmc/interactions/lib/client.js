// @cmc/interactions — built from plugins-src/@cmc/interactions/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/interactions",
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

// plugins-src/@cmc/interactions/src/client.tsx
var client_exports = {};
__export(client_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);
var import_react = require("react");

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

// plugins-src/@cmc/interactions/src/client.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var drafts = /* @__PURE__ */ new Map();
var keyOf = (row) => row.threadId + "\0" + row.id;
var labelOf = (opt) => typeof opt === "string" ? opt : opt?.label;
function Card({ row, done, refresh }) {
  const key = keyOf(row);
  const [answers, setAnswers] = (0, import_react.useState)(() => drafts.get(key) || {});
  const [busy, setBusy] = (0, import_react.useState)(false);
  const [error, setError] = (0, import_react.useState)("");
  const [missingId, setMissingId] = (0, import_react.useState)("");
  const [activeId, setActiveId] = (0, import_react.useState)("");
  const composingRef = (0, import_react.useRef)(false);
  const inputsRef = (0, import_react.useRef)(/* @__PURE__ */ new Map());
  let detail;
  try {
    detail = JSON.parse(row.detail);
  } catch {
  }
  const isQuestion = row.approvalType === "question";
  const questions = isQuestion && Array.isArray(detail?.questions) ? detail.questions : [];
  const submit = async (decision) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const body = isQuestion ? { answers: Object.fromEntries(questions.map((q) => [q.id, { answers: [answers[q.id].trim()] }])) } : { decision };
      const api = hostBus().interactions;
      if (!api) throw Error("\u4F1A\u8BDD\u8FDE\u63A5\u5DF2\u65AD\u5F00");
      await api.respond(row.threadId, row, body);
      done();
    } catch (e) {
      setBusy(false);
      setError(e.message);
      refresh();
    }
  };
  const submitQuestion = () => {
    if (busy) return;
    const firstMissing = questions.find((q) => !answers[q.id]?.trim());
    if (firstMissing) {
      setMissingId(firstMissing.id);
      inputsRef.current.get(firstMissing.id)?.focus();
      return;
    }
    void submit();
  };
  const change = (id, value) => {
    const next = { ...answers, [id]: value };
    setAnswers(next);
    drafts.set(key, next);
    if (drafts.size > 48) drafts.delete(drafts.keys().next().value);
    if (value.trim()) setMissingId((m) => m === id ? "" : m);
  };
  const onTextKeyDown = (q) => (e) => {
    e.stopPropagation();
    if (e.key !== "Enter" || e.shiftKey) return;
    if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    e.preventDefault();
    if (e.repeat) return;
    submitQuestion();
  };
  const onComposition = (on) => (_e) => {
    composingRef.current = on;
  };
  const onCardKeyDown = (e) => {
    if (!isQuestion || busy || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter" && !e.shiftKey && e.target.closest('.cmc-choice[aria-pressed="true"]')) {
      e.preventDefault();
      e.stopPropagation();
      submitQuestion();
      return;
    }
    if (!/^[1-9]$/.test(e.key)) return;
    const tag = e.target.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
    const q = questions.find((x) => x.id === activeId) || questions[0];
    const label = labelOf((q?.options || [])[Number(e.key) - 1]);
    if (label == null) return;
    e.preventDefault();
    e.stopPropagation();
    setActiveId(q.id);
    change(q.id, label);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: "cmc-request", "aria-label": isQuestion ? "\u95EE\u9898" : "\u5BA1\u6279", onKeyDown: onCardKeyDown, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { className: "cmc-title", children: isQuestion ? "\u9700\u8981\u4F60\u7684\u56DE\u7B54" : row.title || "\u7B49\u5F85\u5BA1\u6279" }),
    questions.length ? questions.map((q, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-q", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("p", { className: "cmc-q-text", children: [
        questions.length > 1 ? i + 1 + ". " : "",
        q.question
      ] }),
      (q.options || []).length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "cmc-options", children: (q.options || []).map((opt, n) => {
        const label = labelOf(opt);
        return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", className: "cmc-choice", disabled: busy, "aria-pressed": answers[q.id] === label, onClick: () => {
          setActiveId(q.id);
          change(q.id, label);
        }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: n + 1 }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
            label,
            opt.description && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: opt.description })
          ] })
        ] }, n);
      }) }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "textarea",
        {
          ref: (el) => {
            inputsRef.current.set(q.id, el);
          },
          className: missingId === q.id ? "cmc-input cmc-input-invalid" : "cmc-input",
          rows: 1,
          enterKeyHint: "send",
          "aria-label": q.question,
          disabled: busy,
          value: answers[q.id] || "",
          placeholder: "\u81EA\u884C\u586B\u5199\u56DE\u7B54",
          maxLength: 2e4,
          onChange: (e) => change(q.id, e.target.value),
          onFocus: () => setActiveId(q.id),
          onKeyDown: onTextKeyDown(q),
          onCompositionStart: onComposition(true),
          onCompositionEnd: onComposition(false)
        }
      )
    ] }, q.id)) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", { children: detail?.message || detail?.mcpElicitation?.message || row.detail }),
    error && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "cmc-error", role: "alert", children: error }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("footer", { children: isQuestion ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-primary", disabled: busy || !questions.length, onClick: submitQuestion, children: "\u63D0\u4EA4\u56DE\u7B54" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", disabled: busy, onClick: () => submit("decline"), children: "\u62D2\u7EDD" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-primary", disabled: busy, onClick: () => submit("accept"), children: "\u6279\u51C6" })
    ] }) })
  ] });
}
function Dock({ owner }) {
  const [pending, setPending] = (0, import_react.useState)([]);
  const [version, reload] = (0, import_react.useState)(0);
  const [problem, setProblem] = (0, import_react.useState)("");
  const resolved = (0, import_react.useRef)(/* @__PURE__ */ new Set()).current;
  function done(row) {
    resolved.add(row.id);
    drafts.delete(keyOf(row));
    setPending((rows) => rows.filter((r) => keyOf(r) !== keyOf(row)));
  }
  (0, import_react.useEffect)(() => {
    const api = hostBus().interactions;
    if (!api || !owner) return;
    let generation = 0;
    const live = /* @__PURE__ */ new Set();
    let fetching = false, again = false, disposed = false;
    function refresh() {
      if (fetching) {
        again = true;
        return;
      }
      fetching = true;
      live.clear();
      const tick = ++generation;
      api.pending(owner).then((rows) => {
        if (generation !== tick) return;
        setProblem("");
        setPending((current) => {
          const next = current.filter((r) => r.local || live.has(r.id));
          for (const row of rows) if (!resolved.has(row.id) && !next.some((r) => r.id === row.id)) next.push(row);
          return current.length === next.length && current.every((r, i) => r.id === next[i].id && r.detail === next[i].detail) ? current : next;
        });
      }).catch((e) => {
        if (tick === generation) setProblem(e.message);
      }).finally(() => {
        fetching = false;
        if (again && !disposed) {
          again = false;
          refresh();
        }
      });
    }
    const off = api.watch(owner, (ev) => {
      if (ev.type === "reconcile") {
        refresh();
        return;
      }
      if (ev.type === "approval.requested") {
        const id = ev.approvalId;
        if (!id || resolved.has(id)) return;
        live.add(id);
        setPending((old) => old.some((r) => r.id === id) ? old : [...old, { ...ev, id }]);
      } else if (ev.type === "approval.resolved" || ev.type === "user.message") {
        const id = ev.type === "user.message" ? ev.questionReplyId : ev.approvalId;
        if (!id) return;
        resolved.add(id);
        resolved.add("desktop-question:" + id);
        setPending((old) => old.filter((r) => {
          if (!resolved.has(r.id)) return true;
          drafts.delete(keyOf(r));
          return false;
        }));
      } else if (ev.type === "turn.started") {
        ++generation;
        setPending((old) => old.filter((r) => !r.id.startsWith("desktop-question:")));
      } else if (ev.type === "turn.completed") {
        refresh();
      }
    });
    refresh();
    return () => {
      disposed = true;
      ++generation;
      off();
    };
  }, [owner, version]);
  if (!pending.length && !problem) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "cmc-request-list", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: css }),
    pending.map((r) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Card, { row: r, done: () => done(r), refresh: () => reload((v) => v + 1) }, keyOf(r))),
    problem && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "cmc-retry", title: problem, onClick: () => reload((v) => v + 1), children: "\u91CD\u65B0\u52A0\u8F7D\u5F85\u5904\u7406\u8BF7\u6C42" })
  ] });
}
var css = `
.cmc-request-list{width:min(100%,56rem);margin-inline:auto;box-sizing:border-box;max-height:42vh;overflow:auto;overscroll-behavior:contain;min-width:0;line-height:1.5;flex-shrink:0}
.cmc-request{color-scheme:light dark;margin:4px 0;padding:12px 14px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:14px;font-size:13.5px;line-height:1.5;overflow-wrap:anywhere;background:color-mix(in srgb,currentColor 4%,transparent);box-shadow:0 1px 3px color-mix(in srgb,currentColor 9%,transparent)}
.cmc-request *{box-sizing:border-box}
.cmc-title{display:block;font-size:13px;font-weight:600;opacity:.92}
.cmc-q{margin-top:2px}
.cmc-q-text{margin:10px 0 6px;font-weight:600;font-size:14px}
.cmc-request pre{white-space:pre-wrap;max-height:20vh;overflow:auto;user-select:text;margin:8px 0 0;font:inherit}
.cmc-request small{display:block;opacity:.7;font-size:12px}
.cmc-options{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.cmc-choice{display:inline-flex;gap:8px;text-align:left;align-items:center;max-width:100%;font:inherit;font-size:13.5px;color:inherit;background:transparent;border:1px solid transparent;padding:5px 10px 5px 6px;border-radius:9px;cursor:pointer}
.cmc-choice span{flex:none;min-width:18px;height:18px;display:grid;place-items:center;font-size:11px;line-height:1;border:1px solid color-mix(in srgb,currentColor 26%,transparent);border-radius:6px;padding:0 4px}
.cmc-choice:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.cmc-choice:focus-visible,.cmc-request footer button:focus-visible,.cmc-retry:focus-visible{outline:2px solid #2464d8;outline-offset:1px}
.cmc-choice[aria-pressed=true]{background:color-mix(in srgb,#2464d8 13%,transparent)}
.cmc-choice[aria-pressed=true] span{background:#2464d8;border-color:#2464d8;color:#fff}
.cmc-choice:disabled{opacity:.45;cursor:default}
.cmc-input{width:100%;font:inherit;color:inherit;border:1px solid color-mix(in srgb,currentColor 15%,transparent);border-radius:10px;background:color-mix(in srgb,currentColor 5%,transparent);padding:7px 10px;margin-top:8px;min-height:34px;max-height:120px;resize:none;field-sizing:content;outline:none}
.cmc-input::placeholder{color:color-mix(in srgb,currentColor 45%,transparent)}
.cmc-input:focus{border-color:#2464d8;box-shadow:0 0 0 2px color-mix(in srgb,#2464d8 22%,transparent)}
.cmc-input:disabled{opacity:.5}
.cmc-input-invalid{border-color:#d55441!important;box-shadow:0 0 0 2px color-mix(in srgb,#d55441 20%,transparent)}
.cmc-request footer{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
.cmc-request footer button,.cmc-retry{font:inherit;font-size:13px;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 16%,transparent);padding:6px 14px;border-radius:999px;cursor:pointer}
.cmc-request footer button:hover:not(:disabled),.cmc-retry:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.cmc-request footer button:disabled{opacity:.45;cursor:default}
.cmc-request footer .cmc-primary{background:#2464d8;border-color:#2464d8;color:#fff}
.cmc-request footer .cmc-primary:hover:not(:disabled){background:#1b55bd}
.cmc-error{margin:8px 0 0;color:#d55441;font-size:13px}
@media (prefers-color-scheme:dark){
.cmc-choice[aria-pressed=true]{background:color-mix(in srgb,#3b82f6 20%,transparent)}
.cmc-choice[aria-pressed=true] span{background:#3b82f6;border-color:#3b82f6}
.cmc-choice:focus-visible,.cmc-request footer button:focus-visible,.cmc-retry:focus-visible{outline-color:#3b82f6}
.cmc-input:focus{border-color:#3b82f6;box-shadow:0 0 0 2px color-mix(in srgb,#3b82f6 28%,transparent)}
.cmc-request footer .cmc-primary{background:#2f6fe4;border-color:#2f6fe4}
.cmc-request footer .cmc-primary:hover:not(:disabled){background:#4a86ea}
}
`;
var inject = ["slots"];
function apply(ctx) {
  ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
    name: "conversation.input.dock",
    id: "cmc-requests",
    order: 15,
    inject: (sessionId) => ({ owner: sessionId })
  }, ({ owner }) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Dock, { owner }, owner)));
}

		return module.exports;
	}
});
