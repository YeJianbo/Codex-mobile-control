const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PERMISSION_LABELS = Object.freeze({
    inherit: "跟随网关",
    ask: "每次询问",
    auto: "自动审批",
    full: "完全访问",
});

const RANGE_OPTIONS = Object.freeze([
    { value: "today", label: "今日" },
    { value: "week", label: "本周" },
    { value: "month", label: "本月" },
    { value: "year", label: "今年" },
]);

const RANGE_LABELS = Object.freeze({
    today: "今日",
    week: "本周",
    month: "本月",
    year: "今年",
});

const TABS = Object.freeze([
    { id: "huddle", label: "Huddle" },
    { id: "usage", label: "用量" },
    { id: "subagents", label: "子代理" },
    { id: "approvals", label: "审批" },
]);

const KIND_LABELS = Object.freeze({ ask: "询问", tell: "告知", reply: "回复" });
const DELIVERY_LABELS = Object.freeze({
    queued: "排队中",
    sending: "发送中",
    sent: "已发送",
    inboxed: "已入箱",
    injected: "已送入",
    delivered: "已送达",
    read: "已读",
    processed: "已处理",
    replied: "已回复",
    failed: "发送失败",
    expired: "已过期",
});
const TASK_STATUS_LABELS = Object.freeze({
    running: "运行中",
    idle: "空闲",
    completed: "已完成",
    interrupted: "已中断",
    error: "出错",
    failed: "失败",
    queued: "排队中",
});
const QUOTA_STATUS_LABELS = Object.freeze({
    fresh: "已更新",
    stale: "暂未更新",
    collecting: "读取中",
    unsupported: "不可用",
    disabled: "已关闭",
});
const GOAL_STATUS_LABELS = Object.freeze({
    active: "进行中",
    paused: "已暂停",
    blocked: "受阻",
    usage_limited: "额度受限",
    budget_limited: "预算受限",
    complete: "已完成",
});

function textOf(value) {
    if (typeof value === "string") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
}

function parseJson(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try { return JSON.parse(value); } catch { return null; }
}

function errorText(error, fallback = "请重试") {
    if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
    if (typeof error === "string" && error.trim()) return error.trim();
    return fallback;
}

function responseError(response, fallback) {
    const json = response && response.json;
    if (json && typeof json === "object") {
        for (const key of ["message", "error"]) {
            if (typeof json[key] === "string" && json[key].trim()) return json[key].trim();
        }
    }
    if (response && typeof response.error === "string" && response.error.trim()) return response.error.trim();
    return fallback;
}

function pad2(value) {
    return value < 10 ? "0" + value : String(value);
}

function parseTime(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
    if (typeof value !== "string" || !value.trim()) return NaN;
    const raw = value.trim();
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && !/[-:T]/.test(raw)) return numeric < 1e12 ? numeric * 1000 : numeric;
    return Date.parse(raw);
}

function intText(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    const rounded = Math.round(value);
    const sign = rounded < 0 ? "-" : "";
    const digits = String(Math.abs(rounded));
    let out = "";
    for (let index = 0; index < digits.length; index++) {
        if (index > 0 && (digits.length - index) % 3 === 0) out += ",";
        out += digits[index];
    }
    return sign + out;
}

function decimalText(value, digits) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    let text = value.toFixed(digits);
    if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
    return text;
}

function amountText(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    const abs = Math.abs(value);
    if (abs >= 1e9) return decimalText(value / 1e9, 1) + "B";
    if (abs >= 1e6) return decimalText(value / 1e6, 1) + "M";
    if (abs >= 1e3) return decimalText(value / 1e3, 1) + "K";
    return intText(value);
}

function tokenText(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    const abs = Math.abs(value);
    if (abs >= 1e8) return decimalText(value / 1e8, 2) + "亿";
    if (abs >= 1e4) return decimalText(value / 1e4, 2) + "万";
    return intText(value);
}

function percentText(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    return decimalText(value, 1) + "%";
}

function moneyText(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    if (value !== 0 && Math.abs(value) < 0.000001) return "<$0.000001";
    if (value !== 0 && Math.abs(value) < 0.01) return "$" + decimalText(value, 6);
    return "$" + decimalText(value, 2);
}

function costText(cost) {
    if (!cost || typeof cost !== "object") return "";
    if (typeof cost.usd === "number") {
        const extra = [];
        if (cost.priceDate) extra.push(`价格 ${cost.priceDate}`);
        if (typeof cost.unpricedRecords === "number" && cost.unpricedRecords > 0) {
            extra.push(`${intText(cost.unpricedRecords)} 条未计价`);
        }
        return `参考费用 ${moneyText(cost.usd)}` + (extra.length ? " · " + extra.join(" · ") : "");
    }
    if (typeof cost.cny === "number") return `参考费用 ¥${decimalText(cost.cny, 2)}`;
    if (typeof cost.credits === "number") return `Credits ${amountText(cost.credits)}`;
    if (typeof cost.includedRecords === "number" && cost.includedRecords > 0) {
        return `订阅已包含 ${intText(cost.includedRecords)} 条`;
    }
    return "";
}

function statusLabel(status) {
    return TASK_STATUS_LABELS[status] || textOf(status) || "未知";
}

function statusTone(status) {
    if (status === "running") return "accent";
    if (status === "completed" || status === "idle") return "success";
    if (status === "error" || status === "failed") return "danger";
    if (status === "interrupted" || status === "queued") return "warning";
    return null;
}

function statusPill(status) {
    const label = statusLabel(status);
    const tone = statusTone(status);
    return ui.pill({ key: "status-" + label, text: label, ...(tone ? { tone } : {}) });
}

function goalLabel(status) {
    return GOAL_STATUS_LABELS[status] || textOf(status);
}

function emptyPeersExtra() {
    return { rows: [], nextCursor: undefined, loading: false, error: "" };
}

function emptyMessagesExtra(key) {
    return { key: key || "", rows: [], nextCursor: undefined, loading: false, error: "", recent: { key: key || "", rows: [] } };
}

function emptySubagentsExtra(key) {
    return { key: key || "", rows: [], nextCursor: undefined, loading: false, error: "" };
}

function mergePeers(initial, extra) {
    const out = [];
    const seen = new Set();
    for (const row of [...initial, ...extra]) {
        if (!row || typeof row.peerId !== "string" || !row.peerId || seen.has(row.peerId)) continue;
        seen.add(row.peerId);
        out.push(row);
    }
    return out;
}

function mergeMessages(older, initial) {
    const out = [];
    const seen = new Set();
    for (const row of [...older, ...initial]) {
        if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
        seen.add(row.id);
        out.push(row);
    }
    return out;
}

function mergeSubagents(initial, extra) {
    const out = [];
    const seen = new Set();
    for (const row of [...initial, ...extra]) {
        if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
        seen.add(row.id);
        out.push(row);
    }
    return out;
}

function isCmcSessionId(value) {
    return typeof value === "string" && /^ses_cmc[0-9a-f]+$/.test(value);
}

function plainObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const Sessions = ctx.GetService("Sessions");
    const Layout = ctx.GetService("Layout");
    const Servers = ctx.GetService("Servers");
    const App = ctx.GetService("App");
    const System = ctx.GetService("System");

    function dateTimeText(value) {
        const ms = parseTime(value);
        if (!Number.isFinite(ms)) return "";
        const date = new Date(ms + System.UtcOffset(ms) * 1000);
        if (Number.isNaN(date.getTime())) return "";
        return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
    }

    const refresh = ctx.CreateSignal();
    const subagentRefresh = ctx.CreateSignal();
    const redraw = ctx.CreateSignal();

    if (App.Platform === "windows") {
        const pdfPages = new Map();
        const Images = ctx.GetService("Images");
        const zoomSteps = [50, 67, 80, 100, 125, 150, 175, 200, 250, 300, 400];
        let pdfDisposed = false;
        ctx.Disposing.Connect(() => { pdfDisposed = true; });

        // A visible viewer renews its own check. Closing the tab stops it.
        // The bridge can also see PDFs outside the current project.
        function checkPdf(state) {
            if (state.scheduled) return;
            state.scheduled = true;
            task.delay(2, () => {
                state.scheduled = false;
                if (pdfDisposed) return;
                state.version++;
                state.refresh.Fire();
            });
        }

        ctx.AddFileViewer({
            id: "pdf", title: "PDF", extensions: ["pdf"],
            render(view, { path, sessionId }) {
                const server = routedServerKey();
                const key = JSON.stringify([server, sessionId, path]);
                let state = pdfPages.get(key);
                if (!state) {
                    state = { page: 1, zoom: 100, version: 0, refresh: ctx.CreateSignal(), retry: 0 };
                    pdfPages.set(key, state);
                    if (pdfPages.size > 24) pdfPages.delete(pdfPages.keys().next().value);
                }
                state.refresh.Version();
                checkPdf(state);
                const { page, zoom } = state;
                const url = "/api/cmc/pdf-preview?path=" + Server.EncodeUri(path) + "&page=" + page;
                const result = Server.Resource(url + "&format=meta", state.version, server ? { server } : undefined);
                const data = result.json;
                if (data?.stamp && result.status === "ready") {
                    state.good = data;
                    state.page = data.page;
                    state.failedAt = 0;
                } else if (result.status === "error" || data?.message) {
                    // A compiler can briefly truncate or replace the PDF.
                    if (!state.failedAt) state.failedAt = Date.now();
                    if (Date.now() - state.failedAt > 2500) state.good = null;
                }
                const shown = state.good?.page === state.page ? state.good : null;
                if (!shown && !data && result.status !== "error") return ui.text("正在打开 PDF…", { pad: 12 });
                if (!shown) {
                    return ui.col({ w: "full", pad: 12, gap: 8 }, [
                        ui.text(data?.message || "无法预览 PDF", { wrap: true }),
                        ui.row({ gap: 8 }, [
                            ui.button({ text: "重试", onPress: view.Handler(() => { state.version++; state.refresh.Fire(); }) }),
                            ui.button({ text: "在文件资源管理器中显示", onPress: view.Handler(() => System.Reveal(path)) }),
                        ]),
                    ]);
                }
                const shownPage = shown.page || page;
                const change = (nextPage, nextZoom) => view.Handler(() => {
                    state.page = Math.max(1, Math.min(shown.pages, nextPage));
                    state.zoom = nextZoom;
                    state.refresh.Fire();
                });
                const step = zoomSteps.indexOf(zoom || 100);
                const src = url + "&format=png&stamp=" + Server.EncodeUri(shown.stamp) + "&retry=" + state.retry;
                const image = Images.Load(src);
                const status = Images.State(image).status;
                const picture = status === "failed"
                    ? ui.button({ text: "重新加载", onPress: view.Handler(() => {
                        state.retry++;
                        state.version++;
                        state.refresh.Fire();
                    }) })
                    : view.Memo("pdf-img:" + key, src + status, () => ui.image({
                        image, label: "PDF 第 " + shownPage + " 页",
                        w: "full", h: "full", fit: "contain", preview: false,
                    }));
                return ui.col({ w: "full", h: "full", minH: 0, minW: 0, gap: 4 }, [
                    ui.row({ w: "full", align: "center", justify: "center", gap: 4, wrap: true, shrink: false }, [
                        ...(shown.pages > 1 ? [
                            ui.iconButton({ icon: "chevron-left", label: "上一页", disabled: shownPage <= 1, onPress: change(shownPage - 1, zoom) }),
                            ui.text(shownPage + " / " + shown.pages, { size: 12, tabular: true }),
                            ui.iconButton({ icon: "chevron-right", label: "下一页", disabled: shownPage >= shown.pages, onPress: change(shownPage + 1, zoom) }),
                            ui.divider({ h: 14, w: 1 }),
                        ] : []),
                        ui.iconButton({ icon: "minus", label: "缩小", disabled: step === 0, onPress: change(shownPage, zoomSteps[Math.max(0, step - 1)]) }),
                        ui.text(zoom ? zoom + "%" : "整页", { size: 12, tabular: true }),
                        ui.iconButton({ icon: "plus", label: "放大", disabled: step === zoomSteps.length - 1, onPress: change(shownPage, zoomSteps[Math.min(zoomSteps.length - 1, step + 1)]) }),
                        ui.button({ text: "适宽", disabled: zoom === 100, onPress: change(shownPage, 100) }),
                        ui.button({ text: "整页", disabled: zoom === 0, onPress: change(shownPage, 0) }),
                    ]),
                    ui.col({ key: "page-" + shownPage, w: "full", grow: 1, minH: 0, minW: 0,
                        scrollX: zoom > 100, scrollY: zoom !== 0, align: zoom < 100 ? "center" : "start" }, [
                        ui.col(zoom ? { w: zoom + "%", shrink: false, aspect: shown.width / shown.height }
                            : { w: "full", h: "full", minH: 0 }, [picture]),
                    ]),
                ]);
            },
        });
    }

    const route = "/api/cmc/harness";
    let current = "助手";

    const active = { tab: "huddle" };
    const currentSession = { id: "" };
    const huddleDraft = ctx.CreateEditor("");
    const huddle = {
        selectedPeerId: "",
        selectedPeerName: "",
        peersExtra: emptyPeersExtra(),
        messagesExtra: emptyMessagesExtra(""),
        scrollToIndex: undefined,
        autoScrollKey: "",
        jumpSeq: 0,
        lastMessageCount: 0,
        atEnd: true,
        kind: "tell",
        replyTo: null,
        pending: null,
    };
    const subagents = {
        selectedChildId: "",
        extra: emptySubagentsExtra(""),
    };
    const usageState = { range: "today", lastPoll: 0 };
    const quotaRefresh = ctx.CreateSignal();
    const approvals = { busy: new Set(), rev: 0 };

    // Pending tracker (row badges, dock badge).
    const pendingTracker = {
        bySession: new Map(),
        totalPending: 0,
        loading: false,
        lastFetchAt: 0,
    };
    const sessionStatusCache = new Map();
    let lastSubagentsCount = 0;
    let pluginDisposed = false;
    let pendingTitlebar = null;
    let sidebarSlot = null;
    let pendingInFlight = null;
    let pendingQueued = false;
    let pendingTrailingScheduled = false;

    function resetHuddleComposer() {
        huddle.kind = "tell";
        huddle.replyTo = null;
        huddle.pending = null;
        huddleDraft.SetText("");
    }

    function ensureSession(sid) {
        if (currentSession.id === sid) return;
        currentSession.id = sid;
        lastSubagentsCount = 0;
        huddle.selectedPeerId = "";
        huddle.selectedPeerName = "";
        huddle.peersExtra = emptyPeersExtra();
        huddle.messagesExtra = emptyMessagesExtra("");
        huddle.scrollToIndex = undefined;
        huddle.autoScrollKey = "";
        huddle.jumpSeq = 0;
        huddle.lastMessageCount = 0;
        huddle.atEnd = true;
        resetHuddleComposer();
        subagents.selectedChildId = "";
        subagents.extra = emptySubagentsExtra(sid);
    }

    function refreshAll() {
        huddle.peersExtra = emptyPeersExtra();
        huddle.messagesExtra = emptyMessagesExtra(
            huddle.selectedPeerId ? `${currentSession.id}:${huddle.selectedPeerId}` : ""
        );
        subagents.extra = emptySubagentsExtra(currentSession.id);
        subagentRefresh.Fire();
        refresh.Fire();
        redraw.Fire();
    }

    function setTab(tab) {
        if (!TABS.some((item) => item.id === tab)) return;
        active.tab = tab;
        if (tab === "subagents") {
            subagents.selectedChildId = "";
            refresh.Fire();
        }
        redraw.Fire();
    }

    function supportsPanel(id) {
        return isCmcSessionId(id) || (activeHarness?.id === "opencode" && typeof id === "string" && id.startsWith("ses_"));
    }

    function openPanel(tab) {
        const session = Sessions.Routed();
        if (!supportsPanel(session?.id)) {
            Toast.Info("请先打开一个会话");
            return;
        }
        ensureSession(session.id);
        setTab(tab);
        Layout.OpenPanel("cmc", { sessionId: session.id });
    }

    function eventSessionId(event) {
        const data = plainObject(event && event.data);
        return data && typeof data.sessionID === "string" ? data.sessionID : "";
    }

    function panelNeedsEvent(type) {
        if (type.startsWith("form.")) return active.tab === "approvals";
        if (type.startsWith("permission.")) return active.tab === "approvals";
        if (type === "session.huddle.changed") return active.tab === "huddle";
        if (type === "session.history.changed" || type.startsWith("session.execution.")) return true;
        if (type.startsWith("session.context.") || type.startsWith("session.usage.")) return active.tab === "usage";
        if (type.startsWith("session.inbox.")) return active.tab === "huddle" || active.tab === "approvals";
        if (type === "session.renamed") return active.tab === "huddle" || active.tab === "subagents";
        return false;
    }

    function eventAffectsWindow(sid) {
        if (!sid) return false;
        const routed = Sessions.Routed();
        if (routed && routed.id === sid) return true;
        if (currentSession.id === sid && Layout.PanelState("cmc", sid) === "visible") return true;
        return false;
    }

    function onPanelEvent(event) {
        const type = event && typeof event.type === "string" ? event.type : "";
        if (type.startsWith("form.") || type.startsWith("permission.") || type === "session.cmc.approvals.changed") {
            schedulePendingRefresh();
            if (active.tab === "approvals") refresh.Fire();
            return;
        }
        if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(type)) {
            schedulePendingRefresh();
        } else if (active.tab === "approvals" && (type === "session.history.changed" || type.startsWith("session.execution."))) return;
        if (!panelNeedsEvent(type)) return;
        if (type === "session.huddle.changed") {
            const huddleSid = eventSessionId(event);
            if (!huddleSid || eventAffectsWindow(huddleSid)) refresh.Fire();
            return;
        }
        const sid = eventSessionId(event);
        if (sid && eventAffectsWindow(sid)) refresh.Fire();
    }

    function runAction(view, fallback, action) {
        return view.Handler(async () => {
            try {
                await action();
            } catch (error) {
                Toast.Error(fallback, errorText(error));
            }
        });
    }

    // ---- Assistant switching and session picker (existing behavior) ----

    // The window's own bridge binds one assistant at a time. Switching rebinds
    // that same server in place: the sidebar never lists two harnesses and the
    // window keeps its tab.
    let activeHarness = null;
    let harnessRevision = 0;

    function harnessEntryOf(list) {
        if (!list || typeof list !== "object" || !Array.isArray(list.items)) return null;
        const item = list.items.find((row) => row && row.id === list.current);
        if (!item || typeof item.label !== "string" || !item.label) return null;
        return { id: item.id, label: item.label };
    }

    function routedServerKey() {
        const routed = Sessions.Routed();
        if (routed && typeof routed.serverId === "string" && routed.serverId) return routed.serverId;
        return typeof Servers.Current === "function" ? (Servers.Current() || "") : "";
    }

    function applyHarness(entry, data) {
        if (!entry) return;
        const changed = activeHarness?.id !== entry.id;
        activeHarness = entry;
        current = entry.label;
        syncHarnessVisibility(data);
        if (changed) {
            resetPending();
            quotaRefresh.Fire();
            sidebarSlot?.Refresh();
        }
    }

    // Open the destination first. Closing the outgoing drafts parks their
    // unsent contents in OpenCode instead of carrying them to another agent.
    function syncHarnessTabs(target, key) {
        if (!key) return;
        const previous = Tabs.List().filter(tab => tab && tab.server === key);
        const isDraftTab = (tab) => Boolean(tab && (tab.kind === "draft" || !tab.sessionId));
        if (target) {
            const selected = Tabs.Open({ server: key, sessionId: target });
            if (!selected) return;
            for (const tab of previous) {
                if (tab.id === selected) continue;
                if (isDraftTab(tab)) continue;
                if (tab.sessionId === target) continue;
                Tabs.Close(tab.id);
            }
            return;
        }
        const existingDraft = previous.find(isDraftTab);
        let selected;
        if (existingDraft) {
            selected = existingDraft.id;
            if (typeof Tabs.Focus === "function") Tabs.Focus(selected);
            else {
                const opened = Tabs.Open({ server: key });
                if (opened) selected = opened;
            }
        } else {
            const activeTab = previous.find((tab) => tab.active);
            const directory = activeTab && typeof activeTab.directory === "string" && activeTab.directory
                ? activeTab.directory : undefined;
            selected = Tabs.Open({ server: key, ...(directory ? { directory } : {}) });
            if (!selected) return;
        }
        for (const tab of previous) {
            if (tab.id === selected) continue;
            if (isDraftTab(tab)) continue;
            Tabs.Close(tab.id);
        }
    }

    async function openHarness(id, label) {
        const base = routedServerKey();
        // Snapshot before the old server disconnects. New native pins can
        // include any of these sessions, even if the tab was closed.
        for (const session of Sessions.List()) seenSessions.add(session.id);
        const result = await Server.RequestAsync("POST", route, { id }, base ? { server: base } : undefined);
        if (!result.ok) {
            Toast.Error("无法切换助手", responseError(result, "请重试"));
            return;
        }
        const data = plainObject(result.json);
        const key = base || routedServerKey();
        harnessRevision++;
        applyHarness({ id: data.id, label }, data);
        const target = data && typeof data.initialSessionId === "string" ? data.initialSessionId : "";
        syncHarnessTabs(target, key);
        initialSessionOpened = true;
        refresh.Fire();
    }

    const harnessIcons = {
        codex: "cmc-codex", claude: "cmc-claude", antigravity: "cmc-antigravity",
        "agy-desktop": "cmc-antigravity", grok: "cmc-grok", deepseek: "cmc-deepseek",
        hermes: "terminal", opencode: "cmc-opencode", zcode: "cmc-zcode", pi: "cmc-pi",
        commandcode: "code", acp: "outline-code-brackets",
    };
    const search = ctx.CreateEditor("");
    let picker, harnessItems, switchingTo;
    const harnessDialog = ctx.AddDialog({
        id: "switch-harness", title: "切换助手",
        render(view) {
            const { items, current, base, managing } = picker;
            const query = search.Text().trim().toLowerCase();
            const rows = items.filter(item => (managing || !item.hidden)
                && (item.label.toLowerCase().includes(query) || item.id.includes(query)));
            const choose = item => runAction(view, "无法切换助手", async () => {
                if (switchingTo) return;
                if (item.id === current) return Dialog.Close();
                switchingTo = item.id;
                harnessDialog.Refresh();
                try {
                    await openHarness(item.id, item.label);
                    if (activeHarness?.id === item.id && Dialog.IsOpen("switch-harness")) Dialog.Close();
                } finally {
                    switchingTo = null;
                    harnessDialog.Refresh();
                }
            });
            return ui.col({ w: "full", pad: 12, gap: 4 }, [
                ui.row({ w: "full", align: "center", gap: 6, pb: 4 }, [
                    ui.field({
                        key: "filter", editor: search, placeholder: "搜索助手", grow: 1, clearable: true,
                        onSubmit: rows.length ? choose(rows[0]) : undefined,
                    }),
                    ui.iconButton({
                        key: "manage", icon: managing ? "check" : "settings-gear",
                        label: managing ? "完成" : "管理助手显隐",
                        onPress: view.Handler(() => {
                            picker.managing = !managing;
                            harnessDialog.Refresh();
                        }),
                    }),
                ]),
                ...rows.map(item => ui.row({ key: item.id, w: "full", align: "center", gap: 6 }, [
                    ui.row({
                        key: "choose", grow: 1, minH: 32, px: 8, radius: 6, gap: 8, align: "center",
                        role: "button", label: item.label, focusable: true, selected: item.id === current,
                        hover: "surface-hover", onPress: choose(item),
                    }, [
                        ui.icon(harnessIcons[item.id] || "terminal", { size: 15, color: "text-weak" }),
                        ui.text(item.tag ? "Antigravity" : item.label, { size: 13 }),
                        item.tag ? ui.badge({ text: item.tag }) : null,
                        switchingTo === item.id ? ui.loader({ size: 14 }) : null,
                    ]),
                    managing ? ui.iconButton({
                        key: "visibility", icon: item.hidden ? "outline-eye-slash" : "outline-eye",
                        label: (item.hidden ? "显示 " : "隐藏 ") + item.label, disabled: !!item.saving,
                        onPress: runAction(view, "无法保存助手设置", async () => {
                            if (item.saving) return;
                            item.saving = true;
                            harnessDialog.Refresh();
                            try {
                                const saved = await Server.RequestAsync("PATCH", route, { id: item.id, visible: item.hidden },
                                    base ? { server: base } : undefined);
                                if (!saved.ok) throw new Error(responseError(saved, "请重试"));
                                item.hidden = !item.hidden;
                            } finally {
                                item.saving = false;
                                harnessDialog.Refresh();
                            }
                        }),
                    }) : null,
                ])),
                ...(rows.length ? [] : [ui.text(query ? "没有匹配的助手" : "所有助手已隐藏", { pad: 8 })]),
            ]);
        },
    });
    search.Changed.Connect(() => harnessDialog.Refresh());

    async function switchHarness() {
        const base = routedServerKey();
        if (!harnessItems) {
            const response = await Server.RequestAsync("GET", route, undefined, base ? { server: base } : undefined);
            if (!response.ok) return Toast.Error("无法读取助手列表", responseError(response, "请重试"));
            applyHarness(harnessEntryOf(response.json), response.json);
            harnessItems = response.json.items;
        }
        picker = { items: harnessItems, current: activeHarness.id, base, managing: false };
        search.SetText("");
        Dialog.Open("switch-harness");
        search.Focus();
    }

    function showHarnesses() {
        switchHarness().catch((error) => Toast.Error("无法切换助手", errorText(error)));
    }

    // ---- Pending badges ----

    let hiddenSessions = new Set();
    const seenSessions = new Set();
    // What this window last told the host about each session, so routine
    // approval polls do not re-send every hidden row on every update.
    const ownerApplied = new Map();
    function syncHarnessVisibility(data) {
        if (!Array.isArray(data?.hiddenSessions)) return;
        const foreign = new Set(data.hiddenSessions.filter(id => typeof id === "string" && /^ses_[\w-]+$/.test(id)));
        let next = foreign;
        if (Array.isArray(data.nativePins)) {
            next = new Set(data.nativePins.filter(id => foreign.has(id)));
            for (const session of Sessions.List()) seenSessions.add(session.id);
            for (const id of seenSessions) if (foreign.has(id)) next.add(id);
        }
        if (next.size === hiddenSessions.size && [...next].every(id => hiddenSessions.has(id))) return;
        hiddenSessions = next;
        syncOwnerBadges();
    }

    function syncOwnerBadges() {
        if (!(Sessions && typeof Sessions.SetOwner === "function")) return;
        const desired = new Map();
        for (const sid of hiddenSessions) desired.set(sid, "hide");
        for (const [sid, count] of pendingTracker.bySession) {
            if (count > 0 && isCmcSessionId(sid) && !desired.has(sid)) desired.set(sid, "badge:" + count);
        }
        for (const [sid, key] of desired) {
            if (ownerApplied.get(sid) === key) continue;
            try {
                Sessions.SetOwner(sid, key === "hide" ? { hideFromList: true }
                    : { badge: "待处理 " + key.slice("badge:".length) });
                ownerApplied.set(sid, key);
            } catch { /* noop */ }
        }
        for (const sid of ownerApplied.keys()) {
            if (desired.has(sid)) continue;
            try { Sessions.SetOwner(sid, null); } catch { continue; }
            ownerApplied.delete(sid);
        }
    }

    function clearOwnerBadges() {
        if (Sessions && typeof Sessions.SetOwner === "function") {
            for (const sid of [...ownerApplied.keys()]) {
                try { Sessions.SetOwner(sid, null); } catch { /* noop */ }
            }
        }
        ownerApplied.clear();
    }

    function syncAppBadge() {
        if (App && typeof App.SetBadge === "function") {
            try {
                if (pendingTracker.totalPending > 0) App.SetBadge(pendingTracker.totalPending);
                else App.SetBadge(null);
            } catch { /* unsupported platform */ }
        }
    }

    function refreshPendingTitlebar() {
        if (pendingTitlebar && typeof pendingTitlebar.Refresh === "function") {
            try { pendingTitlebar.Refresh(); } catch { /* noop */ }
        }
    }

    function applyPendingCounts(next) {
        let total = 0;
        for (const count of next.values()) total += count;
        let changed = pendingTracker.totalPending !== total || pendingTracker.bySession.size !== next.size;
        if (!changed) {
            for (const [sid, count] of next) {
                if (pendingTracker.bySession.get(sid) !== count) { changed = true; break; }
            }
        }
        if (!changed) return;
        pendingTracker.bySession = next;
        pendingTracker.totalPending = total;
        syncOwnerBadges();
        syncAppBadge();
        refreshPendingTitlebar();
        redraw.Fire();
    }

    function resetPending() {
        pendingTracker.bySession = new Map();
        pendingTracker.totalPending = 0;
        pendingTracker.lastFetchAt = 0;
        lastSubagentsCount = 0;
        syncOwnerBadges();
        syncAppBadge();
        refreshPendingTitlebar();
        schedulePendingRefresh();
    }

    async function refreshPendingNow() {
        if (pendingInFlight) {
            pendingQueued = true;
            return pendingInFlight;
        }
        pendingTracker.loading = true;
        const serverAtStart = routedServerKey() || "";
        const harnessAtStart = current;
        const run = (async () => {
            try {
                const options = serverAtStart ? { server: serverAtStart } : undefined;
                const response = await Server.RequestAsync("GET", "/api/cmc/approvals", undefined, options);
                if (!response || !response.ok) return;
                if (current !== harnessAtStart || (serverAtStart && routedServerKey() !== serverAtStart)) return;
                const rows = response.json && Array.isArray(response.json.data) ? response.json.data : [];
                const next = new Map();
                for (const row of rows) {
                    if (!row || typeof row.sessionId !== "string" || !row.sessionId) continue;
                    if (!isCmcSessionId(row.sessionId)) continue;
                    next.set(row.sessionId, (next.get(row.sessionId) || 0) + 1);
                }
                applyPendingCounts(next);
            } catch {
                // Keep the last valid counts on failure.
            } finally {
                pendingTracker.loading = false;
                pendingInFlight = null;
                const again = pendingQueued;
                pendingQueued = false;
                if (again && !pluginDisposed) void refreshPendingNow();
            }
        })();
        pendingInFlight = run;
        return run;
    }

    function schedulePendingRefresh() {
        if (pluginDisposed) return;
        if (pendingInFlight) {
            pendingQueued = true;
            return;
        }
        const now = Date.now();
        if (pendingTracker.lastFetchAt !== 0 && now - pendingTracker.lastFetchAt < 1000) {
            if (!pendingTrailingScheduled && typeof task !== "undefined" && task && typeof task.spawn === "function") {
                pendingTrailingScheduled = true;
                task.spawn(async () => {
                    try { await task.wait(1); } catch { /* noop */ }
                    pendingTrailingScheduled = false;
                    if (!pluginDisposed) void refreshPendingNow();
                });
            }
            return;
        }
        pendingTracker.lastFetchAt = now;
        void refreshPendingNow();
    }

    function renderPanelLabel(view, props) {
        const children = [
            ui.text("工作台", { size: 12, weight: "semibold", color: "text-strong" }),
        ];
        if (pendingTracker.totalPending > 0) {
            children.push(ui.badge({ key: "cmc-badge", text: String(pendingTracker.totalPending) }));
        }
        return ui.row({ key: "cmc-panel-label", gap: 6, align: "center" }, children);
    }

    if (typeof ctx.AddMenuItem === "function") {
        ctx.AddMenuItem({
            id: "cmc-copy-thread-id", menu: "session.row", title: "复制网关会话 ID", order: 9,
            when: sid => typeof sid === "string" && /^ses_[\w-]+$/.test(sid),
            run: async sid => {
                const owner = current;
                try {
                    const result = await Server.RequestAsync("GET", "/api/cmc/thread-id?session=" + encodeURIComponent(sid));
                    if (owner !== current) return;
                    if (!result.ok) throw new Error(responseError(result, "没有网关会话 ID"));
                    System.CopyText(result.json.threadId);
                    Toast.Info("已复制网关会话 ID");
                } catch (error) { Toast.Error("复制失败", errorText(error)); }
            },
        });
        ctx.AddMenuItem({
            id: "cmc-open-panel",
            menu: "session.row",
            title: "打开工作台",
            order: 11,
            when: supportsPanel,
            run: (sessionId) => {
                if (supportsPanel(sessionId)) Layout.OpenPanel("cmc", { sessionId });
            },
        });
    }

    if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
        ctx.Disposing.Connect(() => {
            pluginDisposed = true;
            clearOwnerBadges();
            if (App && typeof App.SetBadge === "function") {
                try { App.SetBadge(null); } catch { /* unsupported platform */ }
            }
        });
    }

    function contextPercentOf(tokens) {
        if (!tokens || typeof tokens !== "object") return null;
        if (typeof tokens.contextPercent === "number" && Number.isFinite(tokens.contextPercent)) {
            return tokens.contextPercent;
        }
        if (typeof tokens.context === "number" && Number.isFinite(tokens.context) &&
            typeof tokens.contextWindow === "number" && Number.isFinite(tokens.contextWindow) &&
            tokens.contextWindow > 0) {
            return (tokens.context / tokens.contextWindow) * 100;
        }
        return null;
    }

    function contextValueText(tokens, compact = false) {
        if (!tokens || typeof tokens !== "object") return "";
        if (tokens.contextState === "awaiting_usage") return compact ? "待更新" : "等待下一轮用量";
        const hasContext = typeof tokens.context === "number" && Number.isFinite(tokens.context);
        const hasWindow = typeof tokens.contextWindow === "number" && Number.isFinite(tokens.contextWindow);
        if (hasContext || hasWindow) {
            const left = hasContext ? tokenText(tokens.context) : "—";
            const right = hasWindow ? tokenText(tokens.contextWindow) : "—";
            const pctValue = contextPercentOf(tokens);
            const pct = !compact && pctValue != null ? ` (${percentText(pctValue)})` : "";
            return hasWindow ? `${left} / ${right}${pct}` : left;
        }
        if (tokens.contextState === "unavailable") return compact ? "" : "不可用";
        return "";
    }

    function followRoutedSession(session, resume = false) {
        const id = supportsPanel(session?.id) ? session.id : null;
        const server = session && typeof session.serverId === "string" && session.serverId ? session.serverId : undefined;
        Server.RequestAsync("POST", "/api/cmc/focus", { id, resume: resume === true }, server ? { server } : undefined).catch(() => {});
    }
    Sessions.RoutedChanged.Connect(followRoutedSession);
    followRoutedSession(Sessions.Routed());

    if (typeof ctx.AddTitlebarItem === "function") {
        pendingTitlebar = ctx.AddTitlebarItem({
            id: "cmc-pending",
            show: () => (pendingTracker.totalPending > 0
                ? {
                    label: "待处理 " + pendingTracker.totalPending,
                    title: "处理待审批和子代理请示",
                    icon: "notifications",
                    pressed: true,
                }
                : null),
            run: () => {
                review().catch((error) => Toast.Error("无法处理请求", errorText(error)));
            },
        });
    }

    let harnessRetryPending = false;
    let initialSessionOpened = false;

    function openInitialSession(list) {
        if (initialSessionOpened) return;
        const initial = list && typeof list.initialSessionId === "string" ? list.initialSessionId : "";
        if (!initial || !/^ses_[\w-]+$/.test(initial)) return;
        initialSessionOpened = true;
        const routed = Sessions.Routed();
        if (routed && routed.id === initial) return;
        Tabs.Open({ sessionId: initial });
    }

    async function loadHarness(retry) {
        const revision = harnessRevision;
        let response;
        try {
            response = await Server.RequestAsync("GET", route);
        } catch (error) {
            if (!retry) {
                harnessRetryPending = true;
                return;
            }
            Toast.Error("无法读取当前助手", errorText(error));
            return;
        }
        if (!response.ok) {
            if (!retry && (response.status === 0 || Boolean(response.error))) {
                harnessRetryPending = true;
                return;
            }
            Toast.Error("无法读取当前助手", responseError(response, "请重试"));
            return;
        }
        if (revision !== harnessRevision) return;
        const list = response.json;
        harnessItems = list.items;
        applyHarness(harnessEntryOf(list), list);
        openInitialSession(list);
    }

    Server.Connected.Connect((connected) => {
        if (!connected || !harnessRetryPending) return;
        harnessRetryPending = false;
        void loadHarness(true);
    });

    void loadHarness(false);

    ctx.AddCommand({
        id: "harness",
        title: "切换助手",
        slash: { name: "harness" },
        run: showHarnesses,
    });

    async function choose() {
        const response = await Server.RequestAsync("GET", "/api/cmc/sessions");
        if (!response.ok) {
            Toast.Error("无法获取会话列表", responseError(response, "请重试"));
            return;
        }
        const rows = response.json.data;
        if (!rows.length) {
            Toast.Info("暂无会话");
            return;
        }
        const options = rows.map((session) => ({
            value: session.id,
            label: session.title,
            group: session.directory || "其他项目",
            description: (session.agent || "会话") + (session.status === "running" ? " · 运行中" : ""),
        }));
        options.sort((a, b) => a.group < b.group ? -1 : a.group > b.group ? 1 : 0);
        const sessionId = await Dialog.SelectAsync({
            title: "会话",
            placeholder: "搜索会话",
            options,
        });
        if (sessionId) Tabs.Open({ sessionId });
    }

    // ---- Permission selection ----

    async function choosePermission() {
        const response = await Server.RequestAsync("GET", "/api/cmc/permission");
        if (!response.ok) {
            Toast.Error("无法读取新会话权限", responseError(response, "请重试"));
            return;
        }
        const currentValue = response.json && typeof response.json.value === "string" ? response.json.value : "";
        const scope = current && current !== "助手"
            ? `当前助手：${current}。仅影响当前助手新建的会话。`
            : "仅影响当前助手新建的会话。";
        const picked = await Dialog.SelectAsync({
            title: "新会话权限",
            body: scope,
            placeholder: "选择权限",
            value: currentValue,
            options: [
                { value: "inherit", label: PERMISSION_LABELS.inherit },
                { value: "ask", label: PERMISSION_LABELS.ask },
                { value: "auto", label: PERMISSION_LABELS.auto },
                { value: "full", label: PERMISSION_LABELS.full },
            ],
        });
        if (picked == null || picked === currentValue) return;
        if (!Object.prototype.hasOwnProperty.call(PERMISSION_LABELS, picked)) return;
        const result = await Server.RequestAsync("POST", "/api/cmc/permission", { value: picked });
        if (result.ok) Toast.Success(`新会话权限：${PERMISSION_LABELS[picked]}`);
        else Toast.Error("保存新会话权限失败", responseError(result, "请重试"));
    }

    // ---- Approvals and questions ----

    function approvePayload(row) {
        return {
            id: row.id,
            threadId: row.threadId,
        };
    }

    function approvalSummary(row) {
        const parsed = parseJson(row.detail);
        if (row.approvalType === "question") {
            const questions = parsed && Array.isArray(parsed.questions) ? parsed.questions : [];
            if (!questions.length) return textOf(row.detail).trim().slice(0, 300);
            const labels = questions.map((question) => {
                if (typeof question === "string") return question.trim();
                if (!question || typeof question !== "object") return "";
                return textOf(question.question || question.header || "").trim();
            }).filter(Boolean);
            if (!labels.length) return textOf(row.detail).trim().slice(0, 300);
            return labels.length > 1 ? `${labels[0]}（${labels.length} 题）` : labels[0];
        }
        if (parsed && typeof parsed === "object") {
            for (const key of ["message", "command", "tool", "reason", "title", "action"]) {
                if (typeof parsed[key] === "string" && parsed[key].trim()) return parsed[key].trim().slice(0, 300);
            }
        }
        const raw = textOf(row.detail).trim();
        return raw ? raw.slice(0, 300) : "";
    }

    async function askQuestions(row) {
        const parsed = parseJson(row.detail);
        const questions = parsed && Array.isArray(parsed.questions) ? parsed.questions : [];
        if (!questions.length) {
            Toast.Error("问题内容无效");
            return null;
        }
        const answers = {};
        for (const question of questions) {
            if (!question || typeof question !== "object") {
                Toast.Error("问题内容无效");
                return null;
            }
            const id = typeof question.id === "string" ? question.id.trim() : "";
            if (!id) {
                Toast.Error("问题内容无效");
                return null;
            }
            const header = textOf(question.header).trim();
            const questionText = textOf(question.question).trim();
            const title = questionText || header || "问题";
            const bodyLines = [];
            if (row.session) bodyLines.push(row.session);
            if (header && header !== title) bodyLines.push(header);
            const rawOptions = Array.isArray(question.options) ? question.options : [];
            const options = rawOptions.map((option) => {
                if (typeof option === "string") return { label: option.trim(), description: "" };
                if (!option || typeof option !== "object") return null;
                const label = textOf(option.label || option.text || "").trim();
                if (!label) return null;
                return { label, description: textOf(option.description).trim() };
            }).filter(Boolean);
            let answer = null;
            if (options.length) {
                const choices = options.map((option, index) => ({
                    value: String(index),
                    label: option.label,
                    ...(option.description ? { description: option.description } : {}),
                }));
                choices.push({ value: "custom", label: "自行输入" });
                const picked = await Dialog.SelectAsync({
                    title,
                    ...(bodyLines.length ? { body: bodyLines.join("\n") } : {}),
                    placeholder: "选择答案",
                    options: choices,
                });
                if (picked == null) return null;
                if (picked === "custom") {
                    answer = await Dialog.PromptAsync({
                        title,
                        ...(bodyLines.length ? { body: bodyLines.join("\n") } : {}),
                        secret: question.isSecret === true || question.is_secret === true,
                    });
                } else {
                    const selected = options[Number(picked)];
                    answer = selected ? selected.label : null;
                }
            } else {
                answer = await Dialog.PromptAsync({
                    title,
                    ...(bodyLines.length ? { body: bodyLines.join("\n") } : {}),
                    secret: question.isSecret === true || question.is_secret === true,
                });
            }
            if (answer == null) return null;
            const trimmed = String(answer).trim();
            if (!trimmed) {
                Toast.Error("回答不能为空");
                return null;
            }
            answers[id] = trimmed;
        }
        return answers;
    }

    function validApprovalRow(row) {
        return Boolean(row && typeof row.id === "string" && row.id && typeof row.threadId === "string" && row.threadId);
    }

    async function resolveApproval(row, decision) {
        if (!validApprovalRow(row)) return;
        const key = row.id;
        if (approvals.busy.has(key)) return;
        approvals.busy.add(key);
        approvals.rev++;
        redraw.Fire();
        try {
            const result = await Server.RequestAsync("POST", "/api/cmc/approvals", {
                ...approvePayload(row),
                decision,
            });
            if (result.ok) {
                Toast.Success(decision === "accept" ? "已允许" : "已拒绝");
                refresh.Fire();
                schedulePendingRefresh();
            } else {
                Toast.Error("提交失败", responseError(result, "请重试"));
            }
        } catch (error) {
            Toast.Error("提交失败", errorText(error));
        } finally {
            approvals.busy.delete(key);
            approvals.rev++;
            redraw.Fire();
        }
    }

    async function answerApproval(row) {
        if (!validApprovalRow(row)) return;
        const key = row.id;
        if (approvals.busy.has(key)) return;
        approvals.busy.add(key);
        approvals.rev++;
        redraw.Fire();
        try {
            const answers = await askQuestions(row);
            if (!answers) return;
            const result = await Server.RequestAsync("POST", "/api/cmc/approvals", {
                ...approvePayload(row),
                answers,
            });
            if (result.ok) {
                Toast.Success("已提交回答");
                refresh.Fire();
                schedulePendingRefresh();
            } else {
                Toast.Error("提交失败", responseError(result, "请重试"));
            }
        } catch (error) {
            Toast.Error("提交失败", errorText(error));
        } finally {
            approvals.busy.delete(key);
            approvals.rev++;
            redraw.Fire();
        }
    }

    async function reviewFallback() {
        const response = await Server.RequestAsync("GET", "/api/cmc/approvals");
        if (!response.ok) {
            Toast.Error("无法读取待处理请求", responseError(response, "请重试"));
            return;
        }
        const rows = response.json && Array.isArray(response.json.data) ? response.json.data : [];
        if (!rows.length) {
            Toast.Info("没有待处理请求");
            return;
        }
        const pickedId = await Dialog.SelectAsync({
            title: "待处理请求",
            placeholder: "搜索请求",
            options: rows.map((row) => ({
                value: row.id,
                label: row.title || (row.approvalType === "question" ? "提问" : "审批"),
                description: [row.session, row.approvalType === "question" ? "提问" : "审批"].filter(Boolean).join(" · "),
            })),
        });
        if (!pickedId) return;
        const row = rows.find((item) => item.id === pickedId);
        if (!row) return;
        if (row.approvalType === "question") {
            const answers = await askQuestions(row);
            if (!answers) return;
            const result = await Server.RequestAsync("POST", "/api/cmc/approvals", {
                ...approvePayload(row),
                answers,
            });
            if (result.ok) Toast.Success("已提交回答");
            else Toast.Error("提交失败", responseError(result, "请重试"));
            return;
        }
        const decision = await Dialog.SelectAsync({
            title: row.title || "审批请求",
            body: [row.session, approvalSummary(row)].filter(Boolean).join("\n"),
            placeholder: "选择操作",
            options: [
                { value: "accept", label: "允许一次" },
                { value: "decline", label: "拒绝" },
            ],
        });
        if (!decision) return;
        const result = await Server.RequestAsync("POST", "/api/cmc/approvals", {
            ...approvePayload(row),
            decision,
        });
        if (result.ok) Toast.Success("已提交");
        else Toast.Error("提交失败", responseError(result, "请重试"));
    }

    async function review() {
        const routed = Sessions.Routed();
        if (routed && typeof routed.id === "string" && routed.id.startsWith("ses_cmc")) {
            active.tab = "approvals";
            redraw.Fire();
            Layout.OpenPanel("cmc", { sessionId: routed.id });
            return;
        }
        await reviewFallback();
    }

    // ---- Resource loaders ----

    async function loadMorePeers(sid, cursor) {
        const extra = huddle.peersExtra;
        if (!cursor || extra.loading) return;
        extra.loading = true;
        extra.error = "";
        redraw.Fire();
        try {
            const response = await Server.RequestAsync(
                "GET",
                `/api/cmc/huddle/contacts?session=${Server.EncodeUri(sid)}&limit=50&cursor=${Server.EncodeUri(cursor)}`
            );
            if (currentSession.id !== sid || huddle.peersExtra !== extra) return;
            if (!response.ok) {
                extra.error = responseError(response, "无法加载更早联系人");
                return;
            }
            const rows = response.json && Array.isArray(response.json.peers) ? response.json.peers : [];
            const known = new Set(extra.rows.map((row) => row.peerId));
            const merged = [...extra.rows];
            for (const row of rows) {
                if (!row || typeof row.peerId !== "string" || known.has(row.peerId)) continue;
                known.add(row.peerId);
                merged.push(row);
            }
            extra.rows = merged;
            extra.nextCursor = response.json && typeof response.json.nextCursor === "string"
                ? response.json.nextCursor
                : null;
        } catch (error) {
            if (currentSession.id === sid && huddle.peersExtra === extra) extra.error = errorText(error);
        } finally {
            if (currentSession.id === sid && huddle.peersExtra === extra) {
                extra.loading = false;
                redraw.Fire();
            }
        }
    }

    async function loadMoreMessages(sid, peerId, cursor) {
        const extra = huddle.messagesExtra;
        const key = `${sid}:${peerId}`;
        if (extra.key !== key || !cursor || extra.loading) return;
        extra.loading = true;
        extra.error = "";
        redraw.Fire();
        try {
            const response = await Server.RequestAsync(
                "GET",
                `/api/cmc/huddle/messages?session=${Server.EncodeUri(sid)}&peer=${Server.EncodeUri(peerId)}&limit=50&cursor=${Server.EncodeUri(cursor)}`
            );
            if (currentSession.id !== sid || huddle.messagesExtra !== extra) return;
            if (!response.ok) {
                extra.error = responseError(response, "无法加载更早消息");
                return;
            }
            const rows = response.json && Array.isArray(response.json.messages) ? response.json.messages : [];
            const known = new Set(extra.rows.map((row) => row.id));
            const older = [];
            for (const row of rows) {
                if (!row || typeof row.id !== "string" || known.has(row.id)) continue;
                known.add(row.id);
                older.push(row);
            }
            extra.rows = [...older, ...extra.rows];
            extra.nextCursor = response.json && typeof response.json.nextCursor === "string"
                ? response.json.nextCursor
                : null;
        } catch (error) {
            if (currentSession.id === sid && huddle.messagesExtra === extra) extra.error = errorText(error);
        } finally {
            if (currentSession.id === sid && huddle.messagesExtra === extra) {
                extra.loading = false;
                redraw.Fire();
            }
        }
    }

    async function loadMoreSubagents(sid, cursor) {
        const extra = subagents.extra;
        if (extra.key !== sid || !cursor || extra.loading) return;
        extra.loading = true;
        extra.error = "";
        redraw.Fire();
        try {
            const response = await Server.RequestAsync(
                "GET",
                `/api/cmc/subagents?session=${Server.EncodeUri(sid)}&limit=50&cursor=${Server.EncodeUri(cursor)}`
            );
            if (currentSession.id !== sid || subagents.extra !== extra) return;
            if (!response.ok) {
                extra.error = responseError(response, "无法加载更早子代理");
                return;
            }
            const rows = response.json && Array.isArray(response.json.threads) ? response.json.threads : [];
            const known = new Set(extra.rows.map((row) => row.id));
            const merged = [...extra.rows];
            for (const row of rows) {
                if (!row || typeof row.id !== "string" || known.has(row.id)) continue;
                known.add(row.id);
                merged.push(row);
            }
            extra.rows = merged;
            extra.nextCursor = response.json && typeof response.json.nextCursor === "string"
                ? response.json.nextCursor
                : null;
        } catch (error) {
            if (currentSession.id === sid && subagents.extra === extra) extra.error = errorText(error);
        } finally {
            if (currentSession.id === sid && subagents.extra === extra) {
                extra.loading = false;
                redraw.Fire();
            }
        }
    }

    // ---- Shared UI pieces ----

    function sectionTitle(key, text, extra) {
        return ui.row({ key, w: "full", align: "center", gap: 6, pt: 2 }, [
            ui.text(text, { size: 11, weight: "semibold", color: "text-weak", grow: 1 }),
            extra || null,
        ]);
    }

    function card(key, children) {
        return ui.col({
            key, w: "full", gap: 6, pad: 10, fill: "surface-1", border: "border-weak", radius: 6,
        }, children);
    }

    function kv(key, label, value, options = {}) {
        if (value == null || value === "") return null;
        return ui.row({ key, w: "full", gap: 10, align: "start", justify: "between" }, [
            ui.text(label, { size: 12, color: "text-weak", shrink: false }),
            ui.text(String(value), {
                size: 12, color: options.color || "text-base",
                mono: options.mono === true, tabular: options.tabular === true,
                textAlign: "end", grow: 1, shrink: true,
                ...(options.wrap === true ? { wrap: true, maxLines: 4 } : { truncate: true }),
                ...(options.selectable === true ? { selectable: true } : {}),
            }),
        ]);
    }

    function metricRows(tokens, prefix, includeContext = true) {
        if (!tokens) return [];
        const rows = [];
        rows.push(kv(`${prefix}-input`, "输入", tokenText(tokens.input)));
        rows.push(kv(`${prefix}-output`, "输出", tokenText(tokens.output)));
        if (tokens.cached != null) rows.push(kv(`${prefix}-cached`, "缓存读取", tokenText(tokens.cached)));
        if (tokens.cacheWrite != null) rows.push(kv(`${prefix}-cache-write`, "缓存写入", tokenText(tokens.cacheWrite)));
        if (tokens.reasoning != null) rows.push(kv(`${prefix}-reasoning`, "推理", tokenText(tokens.reasoning)));
        if (tokens.records != null) rows.push(kv(`${prefix}-records`, "记录数", intText(tokens.records)));
        if (includeContext) {
            const ctxText = contextValueText(tokens, false);
            if (ctxText) rows.push(kv(`${prefix}-context`, "上下文", ctxText));
        }
        return rows.filter(Boolean);
    }

    function loadingState(label) {
        return ui.row({ key: "loading", w: "full", align: "center", justify: "center", gap: 8, py: 28 }, [
            ui.loader({ size: 16 }),
            ui.text(label || "正在读取…", { size: 12, color: "text-weak" }),
        ]);
    }

    function emptyState(text) {
        return ui.row({ key: "empty", w: "full", align: "center", justify: "center", py: 28, px: 16 }, [
            ui.text(text, { size: 12, color: "text-weak", textAlign: "center" }),
        ]);
    }

    function errorState(view, message, onRetry) {
        return ui.col({ key: "error", w: "full", align: "center", justify: "center", gap: 8, py: 24, px: 16 }, [
            ui.icon("warning", { size: 18, color: "status-warning" }),
            ui.text(message || "读取失败", { size: 12, color: "text-weak", textAlign: "center", wrap: true }),
            ui.button({
                key: "retry", text: "重试", variant: "outline", size: "small",
                onPress: view.Handler(() => onRetry()),
            }),
        ]);
    }

    function errorLine(text, key = "error-line") {
        return ui.text(text, { key, size: 11, color: "text-weak", wrap: true, px: 2 });
    }

    function loadMoreRow(view, key, label, loading, onPress) {
        return ui.row({ key, w: "full", justify: "center", py: 4 }, [
            ui.button({
                key: "load-more", text: label, variant: "outline", size: "small",
                disabled: loading, loading, onPress: runAction(view, "加载失败", onPress),
            }),
        ]);
    }

    function progressBar(key, value, tone) {
        const clamped = typeof value === "number" && Number.isFinite(value)
            ? Math.max(0, Math.min(100, value))
            : 0;
        return ui.box({ key, w: "full", h: 4, radius: 2, fill: "surface-3" }, [
            ui.box({ key: "fill", w: `${clamped}%`, h: "full", radius: 2, fill: tone }),
        ]);
    }

    function quotaBar(key, value) {
        const tone = value <= 10 ? "status-danger" : value <= 30 ? "status-warning" : "accent";
        return progressBar(key, value, tone);
    }

    function balanceText(balance) {
        if (!balance || typeof balance !== "object") return "";
        if (balance.unlimited === true) return "无限";
        if (typeof balance.amount !== "number") return "";
        const amount = balance.unit === "usd"
            ? moneyText(balance.amount)
            : balance.unit === "cny"
                ? `¥${decimalText(balance.amount, 2)}`
                : amountText(balance.amount);
        const unit = balance.unit === "credits" || !balance.unit ? "Credits" : balance.unit.toUpperCase();
        return `${amount} ${unit}`;
    }

    // ---- Huddle ----

    function newClientRequestId() {
        return "rune-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 6);
    }

    function excerptText(value) {
        const single = textOf(value).replace(/\s+/g, " ").trim();
        if (!single) return "（空消息）";
        return single.length > 48 ? single.slice(0, 47) + "…" : single;
    }

    function startReply(message) {
        if (!message || message.direction !== "incoming") return;
        if (typeof message.id !== "string" || !message.id || message.id.startsWith("pending:")) return;
        huddle.replyTo = { id: message.id, text: message.text || "", kind: message.kind || "" };
        if (typeof huddleDraft.Focus === "function") huddleDraft.Focus();
        redraw.Fire();
    }

    function cancelReply() {
        huddle.replyTo = null;
        redraw.Fire();
    }

    async function submitHuddleMessage(sid, peerId) {
        if (currentSession.id !== sid || huddle.selectedPeerId !== peerId) return;
        const key = `${sid}:${peerId}`;
        if (huddle.messagesExtra.key !== key) return;
        if (huddle.pending && huddle.pending.state === "sending") return;
        const text = huddleDraft.Text().trim();
        if (!text) {
            Toast.Info("请输入消息内容");
            return;
        }
        if (text.length > 20000) {
            Toast.Error("消息过长", "请控制在 20000 字以内");
            return;
        }
        const replyTo = huddle.replyTo && typeof huddle.replyTo.id === "string" && huddle.replyTo.id
            ? huddle.replyTo : null;
        const kind = replyTo ? "reply" : (huddle.kind === "ask" ? "ask" : "tell");
        const signature = JSON.stringify([sid, peerId, kind, replyTo ? replyTo.id : "", text]);
        const previous = huddle.pending && huddle.pending.state === "failed" ? huddle.pending : null;
        const clientRequestId = previous && previous.signature === signature
            ? previous.clientRequestId : newClientRequestId();
        const attempt = {
            key, sessionId: sid, peerId, kind, text,
            replyTo: replyTo ? replyTo.id : "",
            clientRequestId, signature, state: "sending", error: "",
            createdAt: new Date().toISOString(),
        };
        huddle.pending = attempt;
        huddle.autoScrollKey = "";
        redraw.Fire();
        let response;
        try {
            response = await Server.RequestAsync(
                "POST",
                `/api/cmc/huddle/messages?session=${Server.EncodeUri(sid)}`,
                { peerId, kind, text, clientRequestId, ...(attempt.replyTo ? { replyTo: attempt.replyTo } : {}) }
            );
        } catch (error) {
            if (currentSession.id !== sid || huddle.selectedPeerId !== peerId || huddle.pending !== attempt) return;
            attempt.state = "failed";
            attempt.error = errorText(error, "发送失败");
            redraw.Fire();
            return;
        }
        if (currentSession.id !== sid || huddle.selectedPeerId !== peerId || huddle.pending !== attempt) return;
        if (!response || !response.ok) {
            attempt.state = "failed";
            attempt.error = responseError(response, "发送失败");
            redraw.Fire();
            return;
        }
        const sent = plainObject(response.json?.message);
        if (typeof sent?.id !== "string" || !sent.id || typeof sent.deliveryState !== "string" || !sent.deliveryState) {
            attempt.state = "failed";
            attempt.error = "未收到有效的投递回执";
            redraw.Fire();
            return;
        }
        const target = huddle.messagesExtra;
        if (target.key === key) {
            const recent = plainObject(target.recent);
            const rows = recent && recent.key === key && Array.isArray(recent.rows) ? recent.rows : [];
            if (!rows.some((row) => row && row.id === sent.id)) rows.push(sent);
            target.recent = { key, rows: rows.slice(-50) };
            huddle.pending = null;
            huddle.replyTo = null;
            huddle.kind = "tell";
            huddleDraft.SetText("");
            huddle.autoScrollKey = "";
            refresh.Fire();
        }
        redraw.Fire();
    }

    async function chooseHuddlePeer(sid) {
        const path = `/api/cmc/huddle/targets?session=${Server.EncodeUri(sid)}`;
        const server = Sessions.Routed()?.serverId;
        const response = await Server.RequestAsync("GET", path, undefined, server ? { server } : undefined);
        if (currentSession.id !== sid) return;
        if (!response.ok) throw new Error(responseError(response, "无法读取可联系的会话"));
        const peers = Array.isArray(response.json?.peers) ? response.json.peers : [];
        if (!peers.length) return Toast.Info("当前工作区暂无可联系的会话");
        const peerId = await Dialog.SelectAsync({
            title: "新建对话",
            placeholder: "搜索联系人",
            options: peers.map((peer) => ({ value: peer.peerId, label: peer.name })),
        });
        const peer = peers.find((item) => item.peerId === peerId);
        if (peer && currentSession.id === sid) openPeer(peer.peerId, peer.name);
    }

    function openPeer(peerId, name = "") {
        huddle.selectedPeerId = peerId;
        huddle.selectedPeerName = name;
        huddle.messagesExtra = emptyMessagesExtra(`${currentSession.id}:${peerId}`);
        huddle.scrollToIndex = undefined;
        huddle.autoScrollKey = "";
        huddle.jumpSeq = 0;
        huddle.lastMessageCount = 0;
        huddle.atEnd = true;
        resetHuddleComposer();
        redraw.Fire();
    }

    function closePeer() {
        huddle.selectedPeerId = "";
        huddle.selectedPeerName = "";
        huddle.messagesExtra = emptyMessagesExtra("");
        huddle.scrollToIndex = undefined;
        huddle.autoScrollKey = "";
        huddle.jumpSeq = 0;
        huddle.lastMessageCount = 0;
        huddle.atEnd = true;
        resetHuddleComposer();
        redraw.Fire();
    }

    function jumpHuddleEnd(rowCount) {
        if (rowCount <= 0) return;
        huddle.scrollToIndex = rowCount - 1;
        huddle.jumpSeq++;
        redraw.Fire();
    }

    async function editHuddleSettings() {
        const path = "/api/cmc/huddle/settings";
        const result = await Server.RequestAsync("GET", path);
        if (!result.ok) return Toast.Error("读取 Huddle 设置失败", responseError(result, "请重试"));
        const fields = [
            ["tellWakeThreshold", "告知唤醒阈值", "条", 1, 16],
            ["mergeDelayMs", "合并等待", "毫秒", 100, 5000],
            ["askReminderSeconds", "提问提醒间隔", "秒", 10, 3600],
            ["askTtlHours", "提问有效期", "小时", 1, 168],
            ["autoRead", "自动已读", ""],
        ];
        const data = result.json;
        const key = await Dialog.SelectAsync({
            title: "Huddle 设置",
            body: "告知消息攒够条数后，在会话空闲时合并唤醒。提问和有效回复不受条数限制。",
            options: fields.map(([value, label, unit]) => ({
                value, label: label + " · " + (value === "autoRead" ? (data[value] ? "开" : "关") : data[value] + " " + unit),
            })),
        });
        const field = fields.find(row => row[0] === key);
        if (!field) return;
        const [, title, unit, min, max] = field;
        let value;
        if (key === "autoRead") {
            const choice = await Dialog.SelectAsync({
                title, body: "接收方输出内容或调用工具后，将告知和回复标为已读。",
                value: String(data[key]), options: [{value: "true", label: "开"}, {value: "false", label: "关"}],
            });
            if (choice == null) return;
            value = choice === "true";
        } else {
            const input = await Dialog.PromptAsync({ title, body: "当前 " + data[key] + " " + unit + "，请输入 " + min + "–" + max + " 的整数。" });
            if (input == null) return;
            value = Number(input);
            if (!Number.isInteger(value) || value < min || value > max) return Toast.Error("请输入 " + min + "–" + max + " 的整数");
        }
        if (value === data[key]) return;
        const saved = await Server.RequestAsync("POST", path, { [key]: value });
        if (saved.ok) Toast.Success("Huddle 设置已保存");
        else Toast.Error("保存失败", responseError(saved, "请重试"));
    }

    function renderHuddle(view, sid) {
        const contactsPath = `/api/cmc/huddle/contacts?session=${Server.EncodeUri(sid)}&limit=50`;
        const contactsRes = Server.Resource(contactsPath, refresh.Version());
        const contactsData = contactsRes.status !== "error" && contactsRes.json && typeof contactsRes.json === "object"
            ? contactsRes.json
            : null;
        const initialPeers = contactsData && Array.isArray(contactsData.peers) ? contactsData.peers : [];
        const peerRows = mergePeers(initialPeers, huddle.peersExtra.rows);
        const peersCursor = huddle.peersExtra.nextCursor === undefined
            ? (contactsData && typeof contactsData.nextCursor === "string" ? contactsData.nextCursor : null)
            : huddle.peersExtra.nextCursor;
        const selectedId = huddle.selectedPeerId;
        const selectedPeer = selectedId ? peerRows.find((row) => row.peerId === selectedId) : null;
        const messageKey = selectedId ? `${sid}:${selectedId}` : "";
        if (huddle.messagesExtra.key !== messageKey) huddle.messagesExtra = emptyMessagesExtra(messageKey);
        const messagesPath = selectedId
            ? `/api/cmc/huddle/messages?session=${Server.EncodeUri(sid)}&peer=${Server.EncodeUri(selectedId)}&limit=50`
            : "";
        const messagesRes = selectedId ? Server.Resource(messagesPath, refresh.Version()) : null;
        const messagesData = messagesRes && messagesRes.status !== "error" && messagesRes.json && typeof messagesRes.json === "object"
            ? messagesRes.json
            : null;
        const initialMessages = messagesData && Array.isArray(messagesData.messages) ? messagesData.messages : [];
        const messageRows = mergeMessages(huddle.messagesExtra.rows, initialMessages);
        const recent = huddle.messagesExtra.recent;
        const recentRows = recent && recent.key === messageKey && Array.isArray(recent.rows) ? recent.rows : [];
        if (recentRows.length) {
            const byId = new Map(messageRows.map((row, index) => [row.id, index]));
            for (const row of recentRows) {
                const index = byId.get(row.id);
                if (index === undefined) {
                    byId.set(row.id, messageRows.length);
                    messageRows.push(row);
                } else if (row.deliveryHint && messageRows[index].deliveryState === "inboxed" && !messageRows[index].deliveryHint) {
                    messageRows[index] = { ...messageRows[index], deliveryHint: row.deliveryHint };
                }
            }
        }
        const pending = huddle.pending && huddle.pending.key === messageKey ? huddle.pending : null;
        const displayRows = messageRows.slice();
        const referenceText = new Map(messageRows.map((row) => [row.id, row.text]));
        if (pending) {
            displayRows.push({
                id: `pending:${pending.clientRequestId}`,
                direction: "outgoing",
                text: pending.text,
                createdAt: pending.createdAt,
                kind: pending.kind,
                state: pending.state,
                deliveryState: pending.state,
                ...(pending.replyTo ? { replyTo: pending.replyTo } : {}),
                ...(pending.error ? { error: pending.error } : {}),
            });
        }
        const messagesCursor = huddle.messagesExtra.nextCursor === undefined
            ? (messagesData && typeof messagesData.nextCursor === "string" ? messagesData.nextCursor : null)
            : huddle.messagesExtra.nextCursor;
        const draftText = huddleDraft.Text();
        const replyTarget = huddle.replyTo && typeof huddle.replyTo.id === "string" && huddle.replyTo.id
            ? huddle.replyTo : null;

        const version = [
            "cmc-huddle", sid, view.dark, refresh.Version(), redraw.Version(),
            contactsRes.status, contactsRes.generation,
            peerRows.length, String(peersCursor), huddle.peersExtra.loading, huddle.peersExtra.error,
            selectedId,
            messagesRes ? messagesRes.status : "", messagesRes ? messagesRes.generation : 0,
            messageRows.length, String(messagesCursor), huddle.messagesExtra.loading, huddle.messagesExtra.error,
            huddle.jumpSeq, huddle.scrollToIndex == null ? -1 : huddle.scrollToIndex,
            huddleDraft.Version(), draftText.trim() ? 1 : 0,
            huddle.kind, replyTarget ? `${replyTarget.id}:${replyTarget.text}` : "",
            pending ? `${pending.clientRequestId}:${pending.state}:${pending.error}` : "",
            recentRows.map((row) => `${row.id}:${row.state}:${row.deliveryState}:${row.autoWake === undefined ? "" : row.autoWake}:${row.error || ""}`).join(","),
        ].join("|");

        return view.Memo("cmc-huddle", version, () => {
            if (selectedId) {
                const peerName = (selectedPeer && selectedPeer.name) || huddle.selectedPeerName || selectedId;
                const listRows = [];
                if (messageRows.length) {
                    if (messagesRes && messagesRes.status === "error") {
                        listRows.push({
                            key: "msg-refresh-error",
                            render: () => ui.row({ key: "msg-refresh-error-pad", w: "full", px: 12 }, [
                                errorLine(messagesRes.error || "无法刷新消息", "msg-refresh-error-text"),
                            ]),
                        });
                    }
                    if (messagesCursor) {
                        listRows.push({
                            key: "older-messages",
                            render: () => ui.row({ key: "older-messages-pad", w: "full", px: 12 }, [
                                loadMoreRow(
                                    view, "older-messages-row", "加载更早消息", huddle.messagesExtra.loading,
                                    () => loadMoreMessages(sid, selectedId, messagesCursor)
                                ),
                            ]),
                        });
                    }
                    if (huddle.messagesExtra.error) {
                        listRows.push({
                            key: "older-messages-error",
                            render: () => ui.row({ key: "older-messages-error-pad", w: "full", px: 12 }, [
                                errorLine(huddle.messagesExtra.error, "older-messages-error-text"),
                            ]),
                        });
                    }
                    for (const message of displayRows) {
                        const outgoing = message.direction === "outgoing";
                        const pendingRow = typeof message.id === "string" && message.id.startsWith("pending:");
                        const sender = outgoing ? `本会话 → ${peerName}` : `${peerName} → 本会话`;
                        const metaParts = [];
                        const date = dateTimeText(message.createdAt);
                        if (message.deliveryState) metaParts.push(DELIVERY_LABELS[message.deliveryState] || message.deliveryState);
                        else if (message.state) metaParts.push(DELIVERY_LABELS[message.state] || message.state);
                        const deliveryHint = typeof message.deliveryHint === "string" && message.deliveryHint
                            ? message.deliveryHint
                            : (message.deliveryState === "inboxed" && message.autoWake === false ? "已入箱，不会自动唤醒" : "");
                        const messageError = typeof message.error === "string" ? message.error : "";
                        const quote = message.replyTo && referenceText.get(message.replyTo);
                        listRows.push({
                            key: `msg-${message.id}`,
                            render: () => ui.row({
                                key: `msg-${message.id}`, w: "full", px: 12,
                                justify: outgoing ? "end" : "start",
                            }, [
                                ui.col({
                                    key: `bubble-${message.id}`, maxW: 290, shrink: true, gap: 3, pad: 8, radius: 8,
                                    fill: outgoing ? "accent-subtle" : "surface-2",
                                }, [
                                    ui.row({ key: "message-head", w: "full", align: "center", gap: 5 }, [
                                        ui.text(sender, { size: 10, color: "text-weak", grow: 1, shrink: true, truncate: true }),
                                        ui.badge({ key: "kind", text: KIND_LABELS[message.kind] || "消息" }),
                                    ]),
                                    quote ? ui.text("回复 " + excerptText(quote), {
                                        key: "message-quote", size: 11, color: "text-weak", truncate: true,
                                    }) : null,
                                    ui.text(message.text || "（空消息）", {
                                        size: 13, color: "text-base", wrap: true, selectable: true,
                                    }),
                                    ui.row({ key: "message-footer", w: "full", align: "center", gap: 4 }, [
                                        ui.text(metaParts.join(" · "), { size: 10, color: "text-weaker", grow: 1, shrink: true, wrap: true }),
                                        message.direction === "incoming" && !pendingRow ? ui.button({
                                            key: "reply", text: KIND_LABELS.reply, size: "small", variant: "ghost",
                                            onPress: view.Handler(() => startReply(message)),
                                        }) : null,
                                        date ? ui.button({ key: "time", text: "…", size: "small", variant: "ghost",
                                            onPress: view.Handler(() => Toast.Info("发送于 " + date)) }) : null,
                                    ]),
                                    deliveryHint ? ui.text(deliveryHint, {
                                        key: "message-hint", size: 10, color: "text-weaker", wrap: true,
                                    }) : null,
                                    messageError ? ui.text(messageError, {
                                        key: "message-error", size: 10, color: "status-danger", wrap: true,
                                    }) : null,
                                ]),
                            ]),
                        });
                    }
                    if (huddle.autoScrollKey !== messageKey) {
                        huddle.autoScrollKey = messageKey;
                        huddle.scrollToIndex = listRows.length - 1;
                    } else if (displayRows.length > huddle.lastMessageCount && huddle.atEnd !== false) {
                        huddle.scrollToIndex = listRows.length - 1;
                        huddle.jumpSeq++;
                    }
                    huddle.lastMessageCount = displayRows.length;
                }
                const scrollTarget = typeof huddle.scrollToIndex === "number" &&
                    huddle.scrollToIndex >= 0 && huddle.scrollToIndex < listRows.length
                    ? huddle.scrollToIndex
                    : undefined;
                const head = ui.row({ key: "huddle-messages-head", w: "full", minH: 36, px: 12, gap: 6, align: "center" }, [
                    ui.iconButton({
                        key: "back", icon: "outline-arrow-left", label: "返回联系人",
                        variant: "ghost", size: "small",
                        onPress: view.Handler(() => closePeer()),
                    }),
                    ui.text(peerName, {
                        size: 12, weight: "semibold", color: "text-strong",
                        grow: 1, shrink: true, truncate: true,
                    }),
                    selectedPeer && typeof selectedPeer.count === "number"
                        ? ui.text(`${selectedPeer.count} 条`, { size: 11, color: "text-weaker", shrink: false })
                        : null,
                    listRows.length
                        ? ui.button({
                            key: "jump-end", text: "跳到末尾", size: "small", variant: "ghost",
                            onPress: view.Handler(() => jumpHuddleEnd(listRows.length)),
                        })
                        : null,
                ]);
                let body;
                if (messagesRes && messagesRes.status === "error" && !messageRows.length) {
                    body = ui.col({ key: "huddle-message-state", w: "full", grow: 1, minH: 0, pad: 12 }, [
                        errorState(view, messagesRes.error || "无法读取 Huddle 消息", refreshAll),
                    ]);
                } else if (messagesRes && messagesRes.status === "loading" && !messageRows.length) {
                    body = ui.col({ key: "huddle-message-state", w: "full", grow: 1, minH: 0, pad: 12 }, [
                        loadingState("正在读取消息…"),
                    ]);
                } else if (messagesRes && messagesRes.status === "ready" &&
                    (!messagesRes.json || typeof messagesRes.json !== "object" || !Array.isArray(messagesRes.json.messages))) {
                    body = ui.col({ key: "huddle-message-state", w: "full", grow: 1, minH: 0, pad: 12 }, [
                        errorState(view, "网关未返回 Huddle 消息", refreshAll),
                    ]);
                } else if (!displayRows.length) {
                    body = ui.col({ key: "huddle-message-state", w: "full", grow: 1, minH: 0, pad: 12 }, [
                        emptyState("暂无往来消息"),
                    ]);
                } else {
                    // Wrap `ui.virtualList` so `view.Memo`'s root key does not overwrite its scrollToIndex identity.
                    body = ui.col({ key: "huddle-message-list-wrap", w: "full", grow: 1, minH: 0 }, [
                        ui.virtualList({
                            key: `huddle-vlist-${selectedId}-${huddle.jumpSeq}`,
                            w: "full",
                            h: "full",
                            py: 12,
                            gap: 8,
                            count: listRows.length,
                            estimatedRowHeight: 76,
                            version: `${sid}:${selectedId}:${view.dark}:${refresh.Version()}:${listRows.length}:${huddle.messagesExtra.loading}:${huddle.messagesExtra.error}:${huddle.jumpSeq}`,
                            rowKey: (index) => (listRows[index] ? listRows[index].key : String(index)),
                            onVisibleRows: view.Handler((event) => {
                                if (event && typeof event.last === "number") {
                                    huddle.atEnd = event.last >= listRows.length - 1;
                                }
                            }),
                            renderRow: (index) => (listRows[index] ? listRows[index].render() : ui.box({ w: "full", h: 1 })),
                            ...(scrollTarget != null ? { scrollToIndex: scrollTarget } : {}),
                        }),
                    ]);
                }
                const composerRows = [];
                if (replyTarget) {
                    composerRows.push(ui.row({ key: "huddle-reply-row", w: "full", gap: 6, align: "center" }, [
                        ui.badge({ key: "huddle-reply-kind", text: KIND_LABELS.reply }),
                        ui.text("回复 " + excerptText(replyTarget.text), {
                            key: "huddle-reply-text", size: 11, color: "text-weak", grow: 1, shrink: true, truncate: true,
                        }),
                        ui.button({
                            key: "huddle-reply-cancel", text: "取消", size: "small", variant: "ghost",
                            onPress: view.Handler(() => cancelReply()),
                        }),
                    ]));
                } else {
                    composerRows.push(ui.row({ key: "huddle-kind-row", w: "full", gap: 6, align: "center" }, [
                        ui.select({
                            key: "huddle-kind", w: 92, value: huddle.kind === "ask" ? "ask" : "tell",
                            options: [
                                { value: "tell", label: KIND_LABELS.tell },
                                { value: "ask", label: KIND_LABELS.ask },
                            ],
                            onChange: view.Handler((event) => {
                                const value = event && typeof event.value === "string" ? event.value : "";
                                if (value !== "tell" && value !== "ask") return;
                                huddle.kind = value;
                                redraw.Fire();
                            }),
                        }),
                    ]));
                }
                const sending = Boolean(pending && pending.state === "sending");
                const sendNow = () => {
                    submitHuddleMessage(sid, selectedId).catch((error) => {
                        Toast.Error("发送失败", errorText(error));
                    });
                };
                composerRows.push(ui.row({ key: "huddle-send-row", w: "full", gap: 6, align: "end" }, [
                    ui.field({
                        key: "huddle-send-input", editor: huddleDraft, grow: 1, multiline: true,
                        placeholder: "写给 " + peerName,
                        onSubmit: view.Handler(sendNow),
                    }),
                    ui.button({
                        key: "huddle-send", text: "发送", size: "small", variant: "primary",
                        disabled: sending || !draftText.trim(),
                        onPress: view.Handler(sendNow),
                    }),
                ]));
                if (pending && pending.state === "sending") {
                    composerRows.push(ui.text(DELIVERY_LABELS.sending || "发送中", {
                        key: "huddle-send-status", size: 11, color: "text-weak", px: 2,
                    }));
                } else if (pending && pending.state === "failed") {
                    composerRows.push(ui.row({ key: "huddle-send-failed", w: "full", gap: 6, align: "center" }, [
                        ui.text("发送失败：" + (pending.error || "请重试"), {
                            key: "huddle-send-error", size: 11, color: "status-danger", grow: 1, shrink: true, wrap: true,
                        }),
                        ui.button({
                            key: "huddle-send-retry", text: "重试", size: "small", variant: "outline",
                            onPress: view.Handler(sendNow),
                        }),
                    ]));
                }
                const composer = ui.col({
                    key: "huddle-composer", w: "full", gap: 6, px: 10, py: 8,
                }, composerRows);
                return ui.col({ key: "huddle-messages", w: "full", grow: 1, minH: 0 }, [
                    head,
                    ui.divider({ key: "messages-divider", w: "full" }),
                    body,
                    ui.divider({ key: "composer-divider", w: "full" }),
                    composer,
                ]);
            }

            const listNodes = [
                ui.button({
                    key: "huddle-new-conversation", text: "新建对话", variant: "ghost", size: "small",
                    onPress: runAction(view, "无法打开联系人", () => chooseHuddlePeer(sid)),
                }),
            ];
            const readOnlyReason = contactsData && typeof contactsData.readOnlyReason === "string"
                ? contactsData.readOnlyReason : "";
            if (readOnlyReason) {
                const parentSessionId = contactsData && typeof contactsData.parentSessionId === "string"
                    ? contactsData.parentSessionId : "";
                listNodes.push(card("huddle-readonly", [
                    ui.text(readOnlyReason, {
                        key: "huddle-readonly-text", size: 12, color: "text-weak", wrap: true,
                    }),
                    parentSessionId
                        ? ui.row({ key: "huddle-readonly-actions", w: "full", justify: "end" }, [
                            ui.button({
                                key: "huddle-back-parent", text: "回到父会话", variant: "outline", size: "small",
                                onPress: view.Handler(() => Tabs.Open({ sessionId: parentSessionId })),
                            }),
                        ])
                        : null,
                ]));
            }
            if (contactsRes.status === "error") {
                listNodes.push(errorState(view, contactsRes.error || "无法读取 Huddle 联系人", refreshAll));
            } else if (contactsRes.status === "loading" && !contactsData) {
                listNodes.push(loadingState("正在读取 Huddle…"));
            } else if (contactsRes.status === "ready" && !contactsData) {
                listNodes.push(errorState(view, "网关未返回 Huddle 联系人", refreshAll));
            } else if (!peerRows.length && !readOnlyReason) {
                listNodes.push(emptyState("暂无 Huddle 联系人"));
            } else {
                if (contactsRes.status === "error") listNodes.push(errorLine(contactsRes.error || "无法刷新联系人", "contacts-refresh-error"));
                for (const peer of peerRows) {
                    const name = peer.name || peer.peerId;
                    const meta = [
                        dateTimeText(peer.createdAt),
                        typeof peer.count === "number" ? `${intText(peer.count)} 条` : "",
                    ].filter(Boolean).join(" · ");
                    listNodes.push(ui.row({
                        key: `peer-${peer.peerId}`, w: "full", gap: 8, align: "center",
                        px: 10, py: 8, radius: 6, role: "button", label: name,
                        hover: "surface-hover", press: "surface-press",
                        onPress: view.Handler(() => openPeer(peer.peerId)),
                    }, [
                        ui.col({ key: "peer-text", grow: 1, minW: 0, gap: 2 }, [
                            ui.text(name, { size: 13, weight: "medium", color: "text-strong", truncate: true }),
                            peer.preview
                                ? ui.text(peer.preview, { size: 12, color: "text-weak", maxLines: 2, truncate: true })
                                : null,
                            meta ? ui.text(meta, { size: 11, color: "text-weaker", truncate: true }) : null,
                        ]),
                        ui.icon("chevron-right", { size: 14, color: "icon-weaker" }),
                    ]));
                }
                if (peersCursor) {
                    listNodes.push(loadMoreRow(
                        view, "older-peers", "加载更早联系人", huddle.peersExtra.loading,
                        () => loadMorePeers(sid, peersCursor)
                    ));
                }
                if (huddle.peersExtra.error) listNodes.push(errorLine(huddle.peersExtra.error, "older-peers-error"));
            }
            return ui.col({
                key: "huddle-contacts", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 4,
            }, listNodes);
        });
    }

    // ---- Usage ----

    function renderSidebarQuota(view, props) {
        const key = props.server || routedServerKey();
        const entry = activeHarness || { id: "", label: current || "助手" };
        const res = entry.id
            ? Server.Resource("/api/cmc/sidebar-quota?harness=" + Server.EncodeUri(entry.id), quotaRefresh.Version(), key ? { server: key } : {})
            : null;
        const data = res && res.status !== "error" ? res.json : null;
        const usable = data && data.harness === entry.id && !data.unsupported ? data : null;
        const items = Array.isArray(usable?.items) ? usable.items.slice(0, 2) : [];
        const stale = items.find(item => item && item.stale);
        const first = items.find(item => /(?:^|\s)5h$/i.test(item.label)) || items[0];
        const pct = first?.remaining;
        const header = ui.row({ key: "head", w: "full", minH: 34, gap: 4, align: "center" }, [
            ui.row({
                key: "assistant", grow: 1, minW: 0, minH: 28, px: 6, gap: 6, align: "center", radius: 6,
                role: "button", label: "切换助手", help: "切换助手", focusable: true,
                hover: "surface-hover", press: "surface-press",
                onPress: view.Handler(() => showHarnesses()),
            }, [
                ui.icon(entry.id ? (harnessIcons[entry.id] || "terminal") : "terminal", {
                    size: 15, color: "text-weak", shrink: false,
                }),
                ui.text(entry.label || current || "助手", {
                    key: "name", size: 12, weight: "medium", color: "text-strong",
                    grow: 1, shrink: true, truncate: true,
                }),
                ui.icon("chevron-down", { size: 12, color: "icon-weaker", shrink: false }),
            ]),
            data?.unsupported ? null : ui.row({
                key: "quota-ring", w: 32, h: 32, radius: 8, align: "center", justify: "center",
                hover: "surface-hover", press: "surface-press", role: "button", label: "查看额度",
                help: typeof pct === "number" ? [first.label, "剩余", percentText(pct)].join(" ") : "查看额度",
                helpSide: "top", focusable: true,
                onPress: view.Handler(() => Popover.Toggle({
                    id: "quota-details", anchorKey: "quota-ring", side: "top", align: "end", gap: 6,
                    data: { items, lastUpdate: stale ? quotaUpdate(stale.updatedAt) : "" },
                })),
            }, [
                typeof pct === "number" ? ui.progressCircle({
                    appearance: "indicator", size: 16, strokeWidth: 2, percentage: Math.max(0, Math.min(100, pct)),
                    progress: pct <= 10 ? "status-danger" : pct <= 30 ? "status-warning" : "icon-base",
                    overlay: "surface-press",
                }) : ui.text(first?.balance ? balanceText(first.balance) : "—", { size: 11, truncate: true }),
            ]),
        ]);
        return header;
    }

    const Popover = ctx.GetService("Popover");
    ctx.AddPopover({
        id: "quota-details", width: 260,
        render(view, { data }) {
            const rows = data.items.map((item, index) => {
                const reset = dateTimeText(item.resetsAt);
                return ui.col({ key: "window-" + index, w: "full", gap: 6 }, [
                    ui.row({ w: "full", align: "center" }, [
                        ui.text(item.label || "余额", { grow: 1, size: 13, weight: "medium" }),
                        ui.text(item.balance ? balanceText(item.balance) : "剩余 " + percentText(item.remaining),
                            { size: 13, weight: "semibold", tabular: true }),
                    ]),
                    item.balance ? null : quotaBar("bar", item.remaining),
                    reset ? ui.text("重置 " + reset, { size: 12, color: "text-weak", tabular: true }) : null,
                ]);
            });
            return ui.col({
                key: "quota-card", w: 248, pad: 14, gap: 12, radius: 10,
                fill: "bg-base", border: "border-weak", shadow: "floating",
            }, [
                ...rows,
                !rows.length ? ui.text("暂无额度数据", { size: 12, color: "text-weak" }) : null,
                data.lastUpdate ? ui.text(data.lastUpdate, { size: 11, color: "text-weak" }) : null,
                ui.divider({ w: "full" }),
                ui.row({
                    w: "full", align: "center", minH: 28, px: 4, radius: 5, hover: "surface-hover",
                    role: "button", label: "查看用量", onPress: view.Handler(() => {
                        Popover.Close();
                        openPanel("usage");
                    }),
                }, [
                    ui.text("查看用量", { grow: 1, size: 12 }),
                    ui.icon("chevron-right", { size: 13 }),
                ]),
            ]);
        },
    });

    sidebarSlot = ctx.AddSlot({ id: "sidebar-quota", at: "sidebar.footer", render: renderSidebarQuota });

    function quotaUpdate(value) {
        const time = dateTimeText(value);
        return time ? "上次更新 " + time.slice(5) : "暂未更新";
    }

    function quotaSourceCard(source) {
        const children = [];
        const statusText = source.status === "stale" && source.accounts.length ? ""
            : QUOTA_STATUS_LABELS[source.status] || textOf(source.status);
        children.push(ui.row({ key: "head", w: "full", gap: 6, align: "center" }, [
            ui.text(source.label || source.source, {
                size: 12, weight: "semibold", color: "text-strong", grow: 1, shrink: true, truncate: true,
            }),
            statusText ? ui.text(statusText, { size: 11, color: source.status === "disabled" || source.status === "unsupported" ? "text-weaker" : "text-weak", shrink: false }) : null,
        ]));
        if (source.error && !source.accounts.length) {
            children.push(ui.text(source.error, { key: "source-error", size: 12, color: "text-weak", wrap: true }));
            return card(`quota-${source.source}`, children);
        }
        if (source.error) children.push(ui.text(source.error, { key: "source-warning", size: 11, color: "text-weaker", wrap: true }));
        if (!source.accounts.length) {
            children.push(ui.text("暂无额度数据", { key: "no-account", size: 12, color: "text-weak" }));
            return card(`quota-${source.source}`, children);
        }
        for (let accountIndex = 0; accountIndex < source.accounts.length; accountIndex++) {
            const account = source.accounts[accountIndex];
            const accountName = account.label || account.plan || account.accountId || "";
            const accountHeadParts = [];
            if (accountName) accountHeadParts.push(accountName);
            if (account.plan && account.plan !== accountName) accountHeadParts.push(account.plan);
            if (account.active) accountHeadParts.push("当前");
            const accountChildren = [];
            const lastUpdate = account.status === "stale" || (source.status === "stale" && account.status === "fresh")
                ? quotaUpdate(account.updatedAt || source.updatedAt) : "";
            if (accountHeadParts.length || lastUpdate) {
                accountChildren.push(ui.row({ key: "account-head", w: "full", gap: 6, align: "center" }, [
                    ui.text(accountHeadParts.join(" · "), {
                        size: 11, color: "text-weak", grow: 1, shrink: true, truncate: true,
                    }),
                    lastUpdate ? ui.text(lastUpdate, { size: 11, color: "text-weak", shrink: false })
                        : account.status && account.status !== "fresh" && account.status !== source.status
                        ? ui.text(QUOTA_STATUS_LABELS[account.status] || account.status, { size: 10, color: "text-weaker", shrink: false })
                        : null,
                ]));
            }
            if (account.error) {
                accountChildren.push(ui.text(account.error, { key: "account-error", size: 11, color: "status-danger", wrap: true }));
            }
            for (let windowIndex = 0; windowIndex < account.windows.length; windowIndex++) {
                const window = account.windows[windowIndex];
                const remaining = window.remainingPercent;
                const color = remaining == null ? "text-base" : remaining <= 10 ? "status-danger" : remaining <= 30 ? "status-warning" : "text-strong";
                const formatCount = /^tokens?$/i.test(window.unit ?? "") ? tokenText : amountText;
                const usedLimit = window.used != null && window.limit != null
                    ? `${formatCount(window.used)} / ${formatCount(window.limit)}${window.unit ? " " + window.unit : ""}`
                    : window.used != null
                        ? `${formatCount(window.used)}${window.unit ? " " + window.unit : ""}`
                        : window.limit != null
                            ? `${formatCount(window.limit)}${window.unit ? " " + window.unit : ""}`
                            : "";
                const reset = window.resetsAt ? `重置 ${dateTimeText(window.resetsAt)}` : "";
                const meta = [usedLimit, reset].filter(Boolean).join(" · ");
                const windowChildren = [
                    ui.row({ key: "window-head", w: "full", gap: 6, align: "center" }, [
                        ui.text(window.label || "额度", { size: 12, color: "text-base", grow: 1, shrink: true, truncate: true }),
                        ui.text(remaining != null ? percentText(remaining) : "—", {
                            size: 14, weight: "semibold", color, tabular: true, shrink: false,
                        }),
                    ]),
                ];
                if (remaining != null) windowChildren.push(quotaBar("quota-bar", remaining));
                if (meta) windowChildren.push(ui.text(meta, { key: "window-meta", size: 11, color: "text-weaker", wrap: true }));
                accountChildren.push(ui.col({
                    key: `window-${windowIndex}`, w: "full", gap: 4, pt: 4,
                }, windowChildren));
            }
            const balance = balanceText(account.balance);
            if (balance) {
                accountChildren.push(ui.text(`余额 ${balance}`, {
                    key: "account-balance", size: 11, color: "text-weak", wrap: true,
                }));
            }
            if (!accountChildren.length) {
                accountChildren.push(ui.text("暂无额度数据", { key: "no-window", size: 11, color: "text-weaker" }));
            }
            children.push(ui.col({
                key: `account-${account.accountId || accountIndex}`, w: "full", gap: 6, pt: accountIndex ? 8 : 4,
            }, accountChildren));
        }
        return card(`quota-${source.source}`, children);
    }

    function modelRow(model, index, totalTokens) {
        const tokens = model.tokens || {};
        const share = typeof totalTokens === "number" && totalTokens > 0 && typeof tokens.total === "number"
            ? Math.max(0, Math.min(100, tokens.total / totalTokens * 100))
            : null;
        const children = [
            ui.row({ key: "model-head", w: "full", gap: 8, align: "center" }, [
                ui.text(model.id, {
                    size: 12, weight: "medium", color: "text-strong", grow: 1, shrink: true, truncate: true,
                }),
                ui.text(tokenText(tokens.total), { size: 12, color: "text-base", tabular: true, shrink: false }),
            ]),
        ];
        if (model.provider) {
            children.push(ui.text(model.provider, {
                key: "provider", size: 10, color: "text-weaker", truncate: true,
            }));
        }
        const parts = [];
        if (tokens.input != null) parts.push(`输入 ${tokenText(tokens.input)}`);
        if (tokens.output != null) parts.push(`输出 ${tokenText(tokens.output)}`);
        if (tokens.records != null) parts.push(`${intText(tokens.records)} 条`);
        if (share != null) parts.push(`占比 ${percentText(share)}`);
        const cost = costText(model.cost);
        if (cost) parts.push(cost);
        if (share != null) children.push(progressBar("model-bar", share, "accent"));
        if (parts.length) {
            children.push(ui.text(parts.join(" · "), {
                key: "model-meta", size: 11, color: "text-weaker", wrap: true,
            }));
        }
        return ui.col({
            key: `model-${index}-${model.id}`, w: "full", gap: 3,
            pt: index ? 6 : 2,
        }, children);
    }

    function renderUsage(view, sid) {
        const range = usageState.range;
        const path = `/api/cmc/usage?session=${Server.EncodeUri(sid)}&range=${Server.EncodeUri(range)}`;
        const res = Server.Resource(path, refresh.Version());
        const data = res.status !== "error" && res.json && typeof res.json === "object" ? res.json : null;
        const version = [
            "cmc-usage", sid, range, view.dark, refresh.Version(), redraw.Version(),
            res.status, res.generation,
        ].join("|");
        return view.Memo("cmc-usage", version, () => {
            const header = ui.row({ key: "usage-head", w: "full", minH: 36, px: 12, gap: 8, align: "center" }, [
                ui.text("用量", { size: 12, weight: "semibold", color: "text-strong", grow: 1 }),
                ui.select({
                    key: "usage-range", w: 96, value: range, options: RANGE_OPTIONS,
                    onChange: view.Handler((event) => {
                        const value = event && typeof event.value === "string" ? event.value : "";
                        if (!RANGE_OPTIONS.some((option) => option.value === value)) return;
                        usageState.range = value;
                        redraw.Fire();
                    }),
                }),
            ]);
            const bodyNodes = [];
            if (res.status === "error") {
                bodyNodes.push(errorState(view, res.error || "无法读取用量", refreshAll));
            } else if (res.status === "loading" && !data) {
                bodyNodes.push(loadingState("正在读取用量…"));
            } else if (!data) {
                bodyNodes.push(errorState(view, "网关未返回用量数据", refreshAll));
            } else {
                const session = data.session && typeof data.session === "object" ? data.session : null;
                const sessionChildren = [];
                if (session && session.available && session.tokens) {
                    const tokens = session.tokens;
                    const ctxText = contextValueText(tokens, false);
                    sessionChildren.push(ui.row({ key: "total", w: "full", gap: 6, align: "end" }, [
                        ui.text(tokenText(tokens.total), {
                            size: 22, weight: "semibold", color: "text-strong", tabular: true,
                        }),
                        ui.text("累计 Token", { size: 11, color: "text-weaker" }),
                    ]));
                    sessionChildren.push(...metricRows(tokens, "session", false));
                    if (ctxText) {
                        sessionChildren.push(ui.divider({ key: "session-context-divider", w: "full" }));
                        sessionChildren.push(kv("session-context", "当前上下文", ctxText, { tabular: true }));
                    }
                    if (tokens.updatedAt) {
                        sessionChildren.push(ui.text(`更新 ${dateTimeText(tokens.updatedAt)}`, {
                            key: "session-updated", size: 11, color: "text-weaker",
                        }));
                    }
                } else if (session && session.error) {
                    sessionChildren.push(ui.text(session.error, {
                        key: "session-error", size: 12, color: "text-weak", wrap: true,
                    }));
                } else {
                    sessionChildren.push(ui.text("暂无用量数据", {
                        key: "session-empty", size: 12, color: "text-weak",
                    }));
                }
                bodyNodes.push(sectionTitle("session-title", "当前会话"));
                bodyNodes.push(card("usage-session", sessionChildren));

                const stats = data.stats && typeof data.stats === "object" ? data.stats : null;
                const statsRange = stats && stats.range && RANGE_LABELS[stats.range] ? stats.range : range;
                bodyNodes.push(sectionTitle("stats-title", `${RANGE_LABELS[statsRange]}统计`));
                if (!stats || !stats.available) {
                    bodyNodes.push(card("usage-stats-unavailable", [
                        ui.text((stats && stats.error) || "暂无用量统计", {
                            key: "stats-empty", size: 12, color: "text-weak", wrap: true,
                        }),
                    ]));
                } else {
                    const statsChildren = [];
                    const tokens = stats.tokens || {};
                    statsChildren.push(ui.row({ key: "total", w: "full", gap: 6, align: "end" }, [
                        ui.text(tokenText(tokens.total), {
                            size: 22, weight: "semibold", color: "text-strong", tabular: true,
                        }),
                        ui.text("Token", { size: 11, color: "text-weaker" }),
                    ]));
                    statsChildren.push(...metricRows(tokens, "stats"));
                    const cost = costText(stats.cost);
                    if (cost) {
                        statsChildren.push(ui.text(cost, {
                            key: "stats-cost", size: 11, color: "text-weak", wrap: true, pt: 2,
                        }));
                    }
                    if (stats.index && stats.index.running) {
                        statsChildren.push(ui.text("统计索引更新中", {
                            key: "stats-index", size: 11, color: "text-weaker",
                        }));
                    }
                    if (stats.index && stats.index.error) {
                        statsChildren.push(ui.text(stats.index.error, {
                            key: "stats-index-error", size: 11, color: "text-weak", wrap: true,
                        }));
                    }
                    if (stats.updatedAt) {
                        statsChildren.push(ui.text(`更新 ${dateTimeText(stats.updatedAt)}`, {
                            key: "stats-updated", size: 11, color: "text-weaker",
                        }));
                    }
                    const models = Array.isArray(stats.models) ? stats.models : [];
                    if (models.length) {
                        statsChildren.push(ui.divider({ key: "models-divider", w: "full" }));
                        statsChildren.push(ui.text("模型排行", {
                            key: "models-title", size: 11, weight: "semibold", color: "text-weak",
                        }));
                        const totalTokens = tokens.total;
                        for (let index = 0; index < models.length; index++) {
                            statsChildren.push(modelRow(models[index], index, totalTokens));
                        }
                    } else {
                        statsChildren.push(ui.text("暂无模型用量", {
                            key: "models-empty", size: 12, color: "text-weak", pt: 2,
                        }));
                    }
                    bodyNodes.push(card("usage-stats", statsChildren));
                }

                bodyNodes.push(sectionTitle("quota-title", "额度"));
                const quota = data.quota && typeof data.quota === "object" ? data.quota : {};
                const sources = Array.isArray(quota.sources) ? quota.sources : [];
                const errors = Array.isArray(quota.errors) ? quota.errors : [];
                if (sources.length) {
                    for (const source of sources) bodyNodes.push(quotaSourceCard(source));
                    for (let index = 0; index < errors.length; index++) {
                        bodyNodes.push(errorLine(errors[index], `quota-error-${index}`));
                    }
                } else if (errors.length) {
                    bodyNodes.push(card("usage-quota-errors", errors.map((message, index) =>
                        ui.text(message, { key: `error-${index}`, size: 12, color: "text-weak", wrap: true }))
                    ));
                } else {
                    bodyNodes.push(card("usage-quota-empty", [
                        ui.text("暂无额度数据", { key: "quota-empty", size: 12, color: "text-weak" }),
                    ]));
                }
            }
            return ui.col({ key: "usage-view", w: "full", grow: 1, minH: 0 }, [
                header,
                ui.divider({ key: "usage-divider", w: "full" }),
                ui.col({
                    key: "usage-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 8,
                }, bodyNodes),
            ]);
        });
    }

    // ---- Subagents ----

    function renderSubagents(view, sid, res) {
        if (subagents.selectedChildId) {
            const childId = subagents.selectedChildId;
            const path = `/api/cmc/subagents/detail?session=${Server.EncodeUri(sid)}&child=${Server.EncodeUri(childId)}`;
            const res = Server.Resource(path, refresh.Version());
            const data = res.status !== "error" && res.json && typeof res.json === "object" ? res.json : null;
            const version = [
                "cmc-subagent-detail", sid, childId, view.dark,
                refresh.Version(), redraw.Version(), res.status, res.generation,
            ].join("|");
            return view.Memo("cmc-subagent-detail", version, () => {
                const detail = data && data.detail && typeof data.detail === "object" ? data.detail : null;
                const head = ui.row({ key: "sub-detail-head", w: "full", minH: 36, px: 12, gap: 6, align: "center" }, [
                    ui.iconButton({
                        key: "back", icon: "outline-arrow-left", label: "返回子代理列表",
                        variant: "ghost", size: "small",
                        onPress: view.Handler(() => {
                            subagents.selectedChildId = "";
                            redraw.Fire();
                        }),
                    }),
                    ui.text((detail && detail.title) || "子代理", {
                        size: 12, weight: "semibold", color: "text-strong",
                        grow: 1, shrink: true, truncate: true,
                    }),
                    detail && detail.status ? statusPill(detail.status) : null,
                ]);
                const bodyNodes = [];
                if (res.status === "error") {
                    bodyNodes.push(errorState(view, res.error || "无法读取子代理详情", refreshAll));
                } else if (res.status === "loading" && !detail) {
                    bodyNodes.push(loadingState("正在读取子代理…"));
                } else if (!detail) {
                    bodyNodes.push(errorState(view, "网关未返回子代理详情", refreshAll));
                } else {
                    const overview = [];
                    const statusLine = detail.status ? statusLabel(detail.status) : "";
                    const goalStatus = detail.goal && detail.goal.status ? goalLabel(detail.goal.status) : "";
                    const runtimeParts = [
                        statusLine,
                        goalStatus && goalStatus !== statusLine ? `目标${goalStatus}` : "",
                        typeof detail.running === "boolean"
                            ? detail.running ? "运行中" : "未运行"
                            : "",
                    ].filter(Boolean);
                    if (runtimeParts.length) overview.push(kv("detail-status", "状态", [...new Set(runtimeParts)].join(" · ")));
                    if (detail.harness) overview.push(kv("detail-harness", "助手", detail.harness));
                    const roleParts = [detail.role, detail.nickname].filter(Boolean);
                    if (roleParts.length) overview.push(kv("detail-role", "角色", roleParts.join(" · ")));
                    const modelParts = [detail.model, detail.effort].filter(Boolean);
                    if (modelParts.length) overview.push(kv("detail-model", "模型", modelParts.join(" · "), { wrap: true }));
                    if (detail.task) overview.push(kv("detail-task", "任务", detail.task, { wrap: true, selectable: true }));
                    if (detail.goal && detail.goal.objective) {
                        overview.push(kv("detail-goal", "目标", detail.goal.objective, { wrap: true, selectable: true }));
                    }
                    if (detail.goal && (detail.goal.tokensUsed != null || detail.goal.tokenBudget != null)) {
                        const used = detail.goal.tokensUsed != null ? tokenText(detail.goal.tokensUsed) : "—";
                        const budget = detail.goal.tokenBudget != null ? tokenText(detail.goal.tokenBudget) : "—";
                        overview.push(kv("detail-goal-tokens", "目标 Token", `${used} / ${budget}`));
                    }
                    if (detail.updatedAt) overview.push(kv("detail-updated", "更新", dateTimeText(detail.updatedAt)));
                    if (detail.parentThreadId) overview.push(kv("detail-parent", "父会话", detail.parentThreadId, { mono: true, wrap: true, selectable: true }));
                    const detailParentId = (typeof detail.parentSessionId === "string" && detail.parentSessionId)
                        ? detail.parentSessionId
                        : (typeof detail.parentThreadId === "string" && detail.parentThreadId)
                            ? detail.parentThreadId : sid;
                    if (detail.sessionId || detailParentId) {
                        const detailActions = [];
                        if (detail.sessionId) {
                            detailActions.push(ui.button({
                                key: "open-session", text: "打开子会话", variant: "primary", size: "small",
                                onPress: view.Handler(() => {
                                    if (detail.sessionId) Tabs.Open({ sessionId: detail.sessionId });
                                }),
                            }));
                        }
                        if (detailParentId) {
                            detailActions.push(ui.button({
                                key: "back-parent", text: "回到父会话", variant: "outline", size: "small",
                                onPress: view.Handler(() => Tabs.Open({ sessionId: detailParentId })),
                            }));
                        }
                        if (detailActions.length) {
                            overview.push(ui.row({
                                key: "detail-open", w: "full", gap: 6, justify: "end", pt: 4,
                            }, detailActions));
                        }
                    }
                    if (detail.previewError) overview.push(errorLine(detail.previewError, "detail-preview-error"));
                    if (overview.length) bodyNodes.push(card("subagent-overview", overview));

                    const tokenChildren = [];
                    if (detail.tokens) {
                        tokenChildren.push(ui.row({ key: "total", w: "full", gap: 6, align: "end" }, [
                            ui.text(tokenText(detail.tokens.total), {
                                size: 20, weight: "semibold", color: "text-strong", tabular: true,
                            }),
                            ui.text("Token", { size: 11, color: "text-weaker" }),
                        ]));
                        tokenChildren.push(...metricRows(detail.tokens, "child"));
                    } else if (detail.tokensError) {
                        tokenChildren.push(ui.text(detail.tokensError, {
                            key: "tokens-error", size: 12, color: "text-weak", wrap: true,
                        }));
                    } else {
                        tokenChildren.push(ui.text("暂无用量数据", {
                            key: "tokens-empty", size: 12, color: "text-weak",
                        }));
                    }
                    bodyNodes.push(sectionTitle("child-usage-title", "子代理用量"));
                    bodyNodes.push(card("subagent-usage", tokenChildren));

                    if (detail.id) {
                        bodyNodes.push(ui.text(`ID ${detail.id}`, {
                            key: "detail-id", size: 10, color: "text-weaker", mono: true,
                            selectable: true, wrap: true, px: 2,
                        }));
                    }
                }
                return ui.col({ key: "subagent-detail", w: "full", grow: 1, minH: 0 }, [
                    head,
                    ui.divider({ key: "sub-detail-divider", w: "full" }),
                    ui.col({
                        key: "sub-detail-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 8,
                    }, bodyNodes),
                ]);
            });
        }

        const data = res.status !== "error" && res.json && typeof res.json === "object" ? res.json : null;
        if (subagents.extra.key !== sid) subagents.extra = emptySubagentsExtra(sid);
        const initialRows = data && Array.isArray(data.threads) ? data.threads : [];
        const rows = mergeSubagents(initialRows, subagents.extra.rows);
        const cursor = subagents.extra.nextCursor === undefined
            ? (data && typeof data.nextCursor === "string" ? data.nextCursor : null)
            : subagents.extra.nextCursor;
        const version = [
            "cmc-subagents", sid, view.dark, refresh.Version(), redraw.Version(),
            res.status, res.generation, rows.length, String(cursor),
            subagents.extra.loading, subagents.extra.error,
        ].join("|");
        return view.Memo("cmc-subagents-list", version, () => {
            const bodyNodes = [];
            if (res.status === "error") {
                bodyNodes.push(errorState(view, res.error || "无法读取子代理", refreshAll));
            } else if (res.status === "loading" && !data) {
                bodyNodes.push(loadingState("正在读取子代理…"));
            } else if (res.status === "ready" && !data) {
                bodyNodes.push(errorState(view, "网关未返回子代理数据", refreshAll));
            } else if (!rows.length) {
                bodyNodes.push(emptyState("暂无子代理"));
                if (data && data.warning) bodyNodes.push(errorLine(data.warning, "subagents-warning"));
            } else {
                if (data && data.warning) bodyNodes.push(errorLine(data.warning, "subagents-warning"));
                for (const row of rows) {
                    const role = [row.harness, row.role || row.nickname].filter(Boolean).join(" · ");
                    const model = [row.model, row.effort].filter(Boolean).join(" · ");
                    const meta = [role, model].filter(Boolean).join(" · ");
                    const extraParts = [];
                    if (row.goal && row.goal.objective) extraParts.push(`目标 ${row.goal.objective}`);
                    if (row.updatedAt) extraParts.push(dateTimeText(row.updatedAt));
                    const bottom = extraParts.filter(Boolean).join(" · ");
                    bodyNodes.push(ui.col({
                        key: `sub-${row.id}`, w: "full", gap: 4, pad: 10,
                        fill: "surface-1", border: "border-weak", radius: 6,
                        role: "button", label: row.title || row.id,
                        hover: "surface-hover", press: "surface-press",
                        onPress: view.Handler(() => {
                            if (row.native) return Tabs.Open({ sessionId: row.sessionId });
                            subagents.selectedChildId = row.id;
                            redraw.Fire();
                        }),
                    }, [
                        ui.row({ key: "row-head", w: "full", gap: 6, align: "center" }, [
                            ui.icon(harnessIcons[row.harness] || "terminal", { size: 15, color: "text-weak" }),
                            ui.text(row.title || row.id, {
                                size: 13, weight: "medium", color: "text-strong",
                                grow: 1, shrink: true, truncate: true,
                            }),
                            row.status ? statusPill(row.status) : null,
                        ]),
                        row.task && row.task !== row.title
                            ? ui.text(row.task, { key: "row-task", size: 12, color: "text-weak", maxLines: 2, truncate: true })
                            : null,
                        meta ? ui.text(meta, { key: "row-meta", size: 11, color: "text-weaker", truncate: true }) : null,
                        bottom ? ui.text(bottom, { key: "row-bottom", size: 11, color: "text-weaker", wrap: true, maxLines: 2 }) : null,
                        (typeof row.sessionId === "string" && row.sessionId)
                            ? ui.row({ key: "row-actions", w: "full", gap: 6, justify: "end", align: "center" }, [
                                ui.button({
                                    key: "open-child", text: "打开子会话", variant: "ghost", size: "small",
                                    onPress: view.Handler(() => Tabs.Open({ sessionId: row.sessionId })),
                                }),
                                data?.parentSessionId && data.parentSessionId !== sid ? ui.button({
                                    key: "open-parent", text: "回到父会话", variant: "ghost", size: "small",
                                    onPress: view.Handler(() => Tabs.Open({ sessionId: data.parentSessionId })),
                                }) : null,
                            ])
                            : null,
                    ]));
                }
                if (cursor) {
                    bodyNodes.push(loadMoreRow(
                        view, "older-subagents", "加载更早子代理", subagents.extra.loading,
                        () => loadMoreSubagents(sid, cursor)
                    ));
                }
                if (subagents.extra.error) bodyNodes.push(errorLine(subagents.extra.error, "older-subagents-error"));
            }
            return ui.col({
                key: "subagents-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 6,
            }, bodyNodes);
        });
    }

    // ---- Approvals ----

    function renderApprovals(view, sid) {
        const res = Server.Resource("/api/cmc/approvals", refresh.Version());
        const data = res.status !== "error" && res.json && typeof res.json === "object" ? res.json : null;
        const rows = data && Array.isArray(data.data) ? data.data : [];
        const version = [
            "cmc-approvals", sid, view.dark, refresh.Version(), redraw.Version(),
            approvals.rev, res.status, res.generation, pendingTracker.totalPending,
        ].join("|");
        return view.Memo("cmc-approvals-panel", version, () => {
            const head = ui.row({ key: "approvals-head", w: "full", minH: 36, px: 12, gap: 6, align: "center" }, [
                ui.text("待处理请求", { size: 12, weight: "semibold", color: "text-strong", grow: 1 }),
                rows.length ? ui.badge({ key: "count", text: String(rows.length) }) : null,
            ]);
            const bodyNodes = [];
            if (res.status === "error") {
                bodyNodes.push(errorState(view, res.error || "无法读取待处理请求", refreshAll));
            } else if (res.status === "loading" && !data) {
                bodyNodes.push(loadingState("正在读取待处理请求…"));
            } else if (res.status === "ready" && !data) {
                bodyNodes.push(errorState(view, "网关未返回待处理请求", refreshAll));
            } else if (!rows.length) {
                bodyNodes.push(emptyState("暂无待处理请求"));
            } else {
                for (const row of rows) {
                    if (!row || typeof row.id !== "string") continue;
                    const isQuestion = row.approvalType === "question";
                    const busy = approvals.busy.has(row.id);
                    const summary = approvalSummary(row);
                    const kindText = row.isChild ? "子代理请示" : (isQuestion ? "提问" : "审批");
                    const actions = [];
                    if (typeof row.sessionId === "string" && row.sessionId) {
                        actions.push(ui.button({
                            key: "open-session", text: "打开会话", variant: "ghost", size: "small",
                            onPress: view.Handler(() => Tabs.Open({ sessionId: row.sessionId })),
                        }));
                    }
                    if (isQuestion) {
                        actions.push(ui.button({
                            key: "answer", text: "回答", variant: "primary", size: "small",
                            disabled: busy, loading: busy,
                            onPress: runAction(view, "提交失败", () => answerApproval(row)),
                        }));
                    } else {
                        actions.push(ui.button({
                            key: "decline", text: "拒绝", variant: "outline", size: "small",
                            disabled: busy,
                            onPress: runAction(view, "提交失败", () => resolveApproval(row, "decline")),
                        }));
                        actions.push(ui.button({
                            key: "accept", text: "允许一次", variant: "primary", size: "small",
                            disabled: busy, loading: busy,
                            onPress: runAction(view, "提交失败", () => resolveApproval(row, "accept")),
                        }));
                    }
                    bodyNodes.push(ui.col({
                        key: `approval-${row.id}`, w: "full", gap: 6, pad: 10,
                        fill: "surface-1", border: "border-weak", radius: 6,
                    }, [
                        ui.row({ key: "approval-head", w: "full", gap: 6, align: "center" }, [
                            ui.badge({ key: "kind", text: kindText }),
                            ui.text(row.title || (isQuestion ? "需要回答" : "需要审批"), {
                                size: 13, weight: "medium", color: "text-strong",
                                grow: 1, shrink: true, truncate: true,
                            }),
                        ]),
                        row.session
                            ? ui.text(row.session, { key: "approval-session", size: 11, color: "text-weaker", truncate: true })
                            : null,
                        summary
                            ? ui.text(summary, {
                                key: "approval-summary", size: 12, color: "text-weak",
                                wrap: true, maxLines: 4, selectable: true,
                            })
                            : null,
                        ui.row({ key: "approval-actions", w: "full", gap: 6, justify: "end", align: "center" }, actions),
                    ]));
                }
            }
            return ui.col({ key: "approvals-view", w: "full", grow: 1, minH: 0 }, [
                head,
                ui.divider({ key: "approvals-divider", w: "full" }),
                ui.col({
                    key: "approvals-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 8,
                }, bodyNodes),
            ]);
        });
    }

    // ---- Panel shell ----

    function renderPanel(view, props) {
        const sid = typeof props.sessionId === "string" ? props.sessionId : "";
        if (!sid) {
            return emptyState("请先打开一个会话");
        }
        ensureSession(sid);
        const tab = TABS.some((item) => item.id === active.tab) ? active.tab : "huddle";
        const subagentPage = Server.Resource(
            `/api/cmc/subagents?session=${Server.EncodeUri(sid)}&limit=50`,
            subagentRefresh.Version()
        );
        if (Array.isArray(subagentPage.json?.threads)) {
            lastSubagentsCount = mergeSubagents(subagentPage.json.threads, subagents.extra.rows).length;
        }
        let statusRes = null;
        try {
            statusRes = Server.Resource(
                `/api/cmc/session-status?session=${Server.EncodeUri(sid)}`,
                refresh.Version()
            );
        } catch {
            statusRes = null;
        }
        const statusFromRes = statusRes && statusRes.status !== "error" && statusRes.json
            && typeof statusRes.json === "object" ? plainObject(statusRes.json) : null;
        if (statusFromRes) sessionStatusCache.set(sid, statusFromRes);
        const panelStatus = statusFromRes || sessionStatusCache.get(sid) || null;
        const childNav = panelStatus && panelStatus.isChild === true
            && typeof panelStatus.parentSessionId === "string" && panelStatus.parentSessionId
            ? ui.row({
                key: "cmc-child-nav", w: "full", px: 12, py: 6, gap: 6, align: "center",
                fill: "surface-1", border: "border-weak",
            }, [
                ui.text(typeof panelStatus.parentTitle === "string" && panelStatus.parentTitle
                    ? `子会话 · ${panelStatus.parentTitle}` : "子会话", {
                    size: 11, weight: "medium", color: "text-weak", grow: 1, shrink: true, truncate: true,
                }),
                ui.button({
                    key: "cmc-back-parent",
                    text: "返回父会话",
                    size: "small", variant: "outline", shrink: false,
                    onPress: view.Handler(() => Tabs.Open({ sessionId: panelStatus.parentSessionId })),
                }),
            ])
            : null;
        let subview;
        if (tab === "huddle") subview = renderHuddle(view, sid);
        else if (tab === "usage") subview = renderUsage(view, sid);
        else if (tab === "subagents") subview = renderSubagents(view, sid, subagentPage);
        else subview = renderApprovals(view, sid);

        return ui.col({ key: "cmc-panel", w: "full", h: "full", minH: 0, fill: "bg-base" }, [
            ui.row({ key: "cmc-topbar", w: "full", minH: 38, px: 12, gap: 6, align: "center" }, [
                ui.text("工作台", { size: 13, weight: "semibold", color: "text-strong", grow: 1 }),
                ...(tab === "huddle" ? [ui.button({
                    key: "huddle-settings", text: "消息设置", size: "small", variant: "ghost",
                    onPress: view.Handler(() => editHuddleSettings().catch(error => Toast.Error("Huddle 设置失败", errorText(error)))),
                })] : []),
                ui.iconButton({
                    key: "refresh-all", icon: "refresh", label: "刷新", size: "small",
                    onPress: view.Handler(() => refreshAll()),
                }),
            ]),
            ui.row({ key: "cmc-tabs", w: "full", px: 12, py: 4, gap: 4, align: "center" }, TABS.map((item) => {
                let count = 0;
                if (item.id === "approvals") count = pendingTracker.totalPending;
                else if (item.id === "subagents") count = lastSubagentsCount;
                return ui.button({
                    key: `tab-${item.id}`, text: count > 0 ? `${item.label} ${count}` : item.label, size: "small",
                    variant: tab === item.id ? "outline" : "ghost",
                    pressed: tab === item.id,
                    onPress: view.Handler(() => setTab(item.id)),
                });
            })),
            ui.divider({ key: "cmc-tab-divider", w: "full" }),
            childNav,
            ui.col({ key: "cmc-content", w: "full", grow: 1, minH: 0 }, [subview]),
        ]);
    }

    ctx.AddSlot({
        id: "session-agents", at: "session.header", order: 9,
        render(view, props) {
            if (!supportsPanel(props.sessionId)) return null;
            return ui.iconButton({
                icon: "branch-out", label: "本会话子代理", help: "本会话子代理",
                onPress: view.Handler(() => {
                    if (Sessions.Routed()?.id === props.sessionId) openPanel("subagents");
                }),
            });
        },
    });

    ctx.AddPanel({
        id: "cmc",
        title: "工作台",
        description: "对话、用量、子代理与审批",
        icon: "comment",
        order: 70,
        width: 340,
        mobile: { title: "工作台", order: 70, kind: "drawer", icon: "comment" },
        render: renderPanel,
        label: renderPanelLabel,
    });

    // ---- Commands ----

    ctx.AddCommand({
        id: "huddle",
        title: "打开 Huddle",
        section: "session",
        slash: { name: "huddle" },
        requiresSession: true,
        run: () => openPanel("huddle"),
    });

    ctx.AddCommand({
        id: "usage",
        title: "查看用量",
        section: "session",
        slash: { name: "usage" },
        requiresSession: true,
        run: () => openPanel("usage"),
    });

    ctx.AddCommand({
        id: "subagents",
        title: "查看子代理",
        section: "session",
        slash: { name: "subagents" },
        requiresSession: true,
        run: () => openPanel("subagents"),
    });

    ctx.AddCommand({
        id: "approvals",
        title: "处理审批和提问",
        section: "session",
        slash: { name: "approvals" },
        run: () => {
            review().catch((error) => Toast.Error("无法处理请求", errorText(error)));
        },
    });

    ctx.AddCommand({
        id: "sessions",
        title: "切换会话",
        section: "session",
        slash: { name: "sessions" },
        run: () => {
            choose().catch((error) => Toast.Error("打开会话失败", errorText(error)));
        },
    });

    ctx.AddCommand({
        id: "permission",
        title: "设置新会话权限",
        hidden: () => activeHarness?.id === "opencode",
        section: "session",
        slash: { name: "permission" },
        run: () => {
            if (activeHarness?.id === "opencode") return Toast.Info("请使用 OpenCode 原生权限设置");
            choosePermission().catch((error) => Toast.Error("设置新会话权限失败", errorText(error)));
        },
    });

    // Keep the visible panel current (existing fallback), plus event-driven updates.
    let disposed = false;
    let quotaPoll = Date.now();
    ctx.Disposing.Connect(() => { disposed = true; });
    task.spawn(async () => {
        while (!disposed) {
            await task.wait(10);
            if (disposed) return;
            if (Date.now() - quotaPoll >= 60000) {
                quotaPoll = Date.now();
                quotaRefresh.Fire();
            }
            const reconcilePending = Date.now() - pendingTracker.lastFetchAt >= 60000;
            if (reconcilePending) schedulePendingRefresh();
            const session = Sessions.Routed();
            if (!supportsPanel(session?.id)) continue;
            if (Layout.PanelState("cmc", session.id) !== "visible") continue;
            if (active.tab === "approvals" && !reconcilePending) continue;
            if (active.tab === "usage") {
                const now = Date.now();
                if (now - usageState.lastPoll < 30000) continue;
                usageState.lastPoll = now;
            }
            refresh.Fire();
        }
    });

    // Refresh panel data from server events.
    for (const prefix of [
        "session.history.changed", "session.execution.", "session.context.", "session.usage.",
        "session.inbox.", "session.renamed", "permission.", "session.huddle.changed",
    ]) {
        Server.OnEvent(prefix).Connect(onPanelEvent);
    }
    Server.OnEvent("form.").Connect(onPanelEvent);
    Server.OnEvent("session.cmc.approvals.changed").Connect(onPanelEvent);
    Server.OnEvent("experimental.job.").Connect(event => {
        if (eventAffectsWindow(eventSessionId(event))) {
            subagentRefresh.Fire();
            if (active.tab === "subagents") refresh.Fire();
        }
    });
    ctx.FocusChanged.Connect(focused => {
        if (!focused) return;
        followRoutedSession(Sessions.Routed(), true);
        schedulePendingRefresh();
        refresh.Fire();
    });
    Server.Connected.Connect((connected) => {
        if (!connected) return;
        subagentRefresh.Fire();
        refresh.Fire();
        schedulePendingRefresh();
    });
    Sessions.RoutedChanged.Connect(() => {
        schedulePendingRefresh();
    });

    schedulePendingRefresh();
});
