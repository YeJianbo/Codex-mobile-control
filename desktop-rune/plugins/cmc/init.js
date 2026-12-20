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
    stale: "缓存",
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

function dateTimeText(value) {
    const ms = parseTime(value);
    if (!Number.isFinite(ms)) return "";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "";
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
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
    return { key: key || "", rows: [], nextCursor: undefined, loading: false, error: "" };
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

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const Sessions = ctx.GetService("Sessions");
    const Layout = ctx.GetService("Layout");

    const refresh = ctx.CreateSignal();
    const redraw = ctx.CreateSignal();
    const route = "/api/cmc/harness";
    let current = "助手";

    const active = { tab: "huddle" };
    const currentSession = { id: "" };
    const huddle = {
        selectedPeerId: "",
        peersExtra: emptyPeersExtra(),
        messagesExtra: emptyMessagesExtra(""),
    };
    const subagents = {
        selectedChildId: "",
        extra: emptySubagentsExtra(""),
    };
    const usageState = { range: "today", lastPoll: 0 };
    const approvals = { busy: new Set(), rev: 0 };

    function ensureSession(sid) {
        if (currentSession.id === sid) return;
        currentSession.id = sid;
        huddle.selectedPeerId = "";
        huddle.peersExtra = emptyPeersExtra();
        huddle.messagesExtra = emptyMessagesExtra("");
        subagents.selectedChildId = "";
        subagents.extra = emptySubagentsExtra(sid);
    }

    function refreshAll() {
        huddle.peersExtra = emptyPeersExtra();
        huddle.messagesExtra = emptyMessagesExtra(
            huddle.selectedPeerId ? `${currentSession.id}:${huddle.selectedPeerId}` : ""
        );
        subagents.extra = emptySubagentsExtra(currentSession.id);
        refresh.Fire();
        redraw.Fire();
    }

    function setTab(tab) {
        if (!TABS.some((item) => item.id === tab)) return;
        active.tab = tab;
        redraw.Fire();
    }

    function openPanel(tab) {
        const session = Sessions.Routed();
        if (!session || typeof session.id !== "string" || !session.id.startsWith("ses_cmc")) {
            Toast.Info("请先打开一个 CMC 会话");
            return;
        }
        active.tab = tab;
        redraw.Fire();
        Layout.OpenPanel("cmc", { sessionId: session.id });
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

    async function switchHarness() {
        const response = await Server.RequestAsync("GET", route);
        if (!response.ok) return Toast.Error("无法读取助手列表", responseError(response, "请重试"));
        const list = response.json;
        const id = await Dialog.SelectAsync({
            title: "在独立窗口打开助手",
            placeholder: "搜索助手",
            value: list.current,
            options: list.items.map((item) => ({
                value: item.id, label: item.label,
                description: item.id === list.current ? "当前窗口" : "",
            })),
        });
        if (!id || id === list.current) return;
        const result = await Server.RequestAsync("POST", route, { id });
        if (!result.ok) Toast.Error("无法打开助手", responseError(result, "请重试"));
    }

    function showHarnesses() {
        switchHarness().catch((error) => Toast.Error("无法打开助手", errorText(error)));
    }

    const harnessButton = ctx.AddTitlebarItem({
        id: "harness",
        show: () => ({ label: current, title: "切换 CMC 助手", icon: "chevron-down" }),
        run: showHarnesses,
    });

    Server.RequestAsync("GET", route).then((response) => {
        if (!response.ok) return;
        const list = response.json;
        const selected = list.items.find((item) => item.id === list.current);
        if (selected) {
            current = selected.label;
            harnessButton.Refresh();
        }
    }).catch((error) => Toast.Error("无法读取当前助手", errorText(error)));

    ctx.AddCommand({
        id: "harness",
        title: "切换 CMC 助手",
        group: "CMC",
        slash: { name: "cmc-harness" },
        run: showHarnesses,
    });

    async function choose() {
        const response = await Server.RequestAsync("GET", "/api/cmc/sessions");
        if (!response.ok) {
            Toast.Error("无法获取 CMC 会话", responseError(response, "请重试"));
            return;
        }
        const rows = response.json.data;
        if (!rows.length) {
            Toast.Info("暂无 CMC 会话");
            return;
        }
        const options = rows.map((session) => ({
            value: session.id,
            label: session.title,
            group: session.directory || "其他项目",
            description: (session.agent || "CMC") + (session.status === "running" ? " · 运行中" : ""),
        }));
        options.sort((a, b) => a.group < b.group ? -1 : a.group > b.group ? 1 : 0);
        const sessionId = await Dialog.SelectAsync({
            title: "CMC 会话",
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
            ? `当前助手：${current}。仅影响当前助手新建的 CMC 会话。`
            : "仅影响当前助手新建的 CMC 会话。";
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
            title: "CMC 待处理请求",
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

    function metricRows(tokens, prefix) {
        if (!tokens) return [];
        const rows = [];
        rows.push(kv(`${prefix}-input`, "输入", amountText(tokens.input)));
        rows.push(kv(`${prefix}-output`, "输出", amountText(tokens.output)));
        if (tokens.cached != null) rows.push(kv(`${prefix}-cached`, "缓存读取", amountText(tokens.cached)));
        if (tokens.cacheWrite != null) rows.push(kv(`${prefix}-cache-write`, "缓存写入", amountText(tokens.cacheWrite)));
        if (tokens.reasoning != null) rows.push(kv(`${prefix}-reasoning`, "推理", amountText(tokens.reasoning)));
        if (tokens.records != null) rows.push(kv(`${prefix}-records`, "记录数", intText(tokens.records)));
        if (tokens.context != null || tokens.contextWindow != null) {
            const left = tokens.context != null ? amountText(tokens.context) : "—";
            const right = tokens.contextWindow != null ? amountText(tokens.contextWindow) : "—";
            const pct = tokens.contextPercent != null ? ` (${percentText(tokens.contextPercent)})` : "";
            rows.push(kv(`${prefix}-context`, "上下文", `${left} / ${right}${pct}`));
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

    function openPeer(peerId) {
        huddle.selectedPeerId = peerId;
        huddle.messagesExtra = emptyMessagesExtra(`${currentSession.id}:${peerId}`);
        redraw.Fire();
    }

    function closePeer() {
        huddle.selectedPeerId = "";
        huddle.messagesExtra = emptyMessagesExtra("");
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
        const messagesCursor = huddle.messagesExtra.nextCursor === undefined
            ? (messagesData && typeof messagesData.nextCursor === "string" ? messagesData.nextCursor : null)
            : huddle.messagesExtra.nextCursor;

        const version = [
            "cmc-huddle", sid, view.dark, refresh.Version(), redraw.Version(),
            contactsRes.status, contactsRes.generation,
            peerRows.length, String(peersCursor), huddle.peersExtra.loading, huddle.peersExtra.error,
            selectedId,
            messagesRes ? messagesRes.status : "", messagesRes ? messagesRes.generation : 0,
            messageRows.length, String(messagesCursor), huddle.messagesExtra.loading, huddle.messagesExtra.error,
        ].join("|");

        return view.Memo("cmc-huddle", version, () => {
            if (selectedId) {
                const peerName = (selectedPeer && selectedPeer.name) || selectedId;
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
                ]);
                const bodyNodes = [];
                if (messagesRes && messagesRes.status === "error" && !messageRows.length) {
                    bodyNodes.push(errorState(view, messagesRes.error || "无法读取 Huddle 消息", refreshAll));
                } else if (messagesRes && messagesRes.status === "loading" && !messageRows.length) {
                    bodyNodes.push(loadingState("正在读取消息…"));
                } else if (messagesRes && messagesRes.status === "ready" &&
                    (!messagesRes.json || typeof messagesRes.json !== "object" || !Array.isArray(messagesRes.json.messages))) {
                    bodyNodes.push(errorState(view, "网关未返回 Huddle 消息", refreshAll));
                } else if (!messageRows.length) {
                    bodyNodes.push(emptyState("暂无往来消息"));
                } else {
                    if (messagesRes && messagesRes.status === "error") bodyNodes.push(errorLine(messagesRes.error || "无法刷新消息", "msg-refresh-error"));
                    if (messagesCursor) {
                        bodyNodes.push(loadMoreRow(
                            view, "older-messages", "加载更早消息", huddle.messagesExtra.loading,
                            () => loadMoreMessages(sid, selectedId, messagesCursor)
                        ));
                    }
                    if (huddle.messagesExtra.error) bodyNodes.push(errorLine(huddle.messagesExtra.error, "older-messages-error"));
                    for (const message of messageRows) {
                        const outgoing = message.direction === "outgoing";
                        const sender = outgoing ? `本会话 → ${peerName}` : `${peerName} → 本会话`;
                        const metaParts = [];
                        const date = dateTimeText(message.createdAt);
                        if (message.deliveryState) metaParts.push(DELIVERY_LABELS[message.deliveryState] || message.deliveryState);
                        else if (message.state) metaParts.push(DELIVERY_LABELS[message.state] || message.state);
                        bodyNodes.push(ui.row({
                            key: `msg-${message.id}`, w: "full",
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
                                ui.text(message.text || "（空消息）", {
                                    size: 13, color: "text-base", wrap: true, selectable: true,
                                }),
                                ui.row({ key: "message-footer", w: "full", align: "center", gap: 4 }, [
                                    ui.text(metaParts.join(" · "), { size: 10, color: "text-weaker", grow: 1, shrink: true, wrap: true }),
                                    date ? ui.button({ key: "time", text: "…", size: "small", variant: "ghost",
                                        onPress: view.Handler(() => Toast.Info("发送于 " + date)) }) : null,
                                ]),
                            ]),
                        ]));
                    }
                }
                return ui.col({ key: "huddle-messages", w: "full", grow: 1, minH: 0 }, [
                    head,
                    ui.divider({ key: "messages-divider", w: "full" }),
                    ui.col({ key: "huddle-message-list", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 8 }, bodyNodes),
                ]);
            }

            const listNodes = [];
            if (contactsRes.status === "error") {
                listNodes.push(errorState(view, contactsRes.error || "无法读取 Huddle 联系人", refreshAll));
            } else if (contactsRes.status === "loading" && !contactsData) {
                listNodes.push(loadingState("正在读取 Huddle…"));
            } else if (contactsRes.status === "ready" && !contactsData) {
                listNodes.push(errorState(view, "网关未返回 Huddle 联系人", refreshAll));
            } else if (!peerRows.length) {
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

    function quotaSourceCard(source) {
        const children = [];
        const statusText = QUOTA_STATUS_LABELS[source.status] || textOf(source.status);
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
            if (accountHeadParts.length) {
                accountChildren.push(ui.row({ key: "account-head", w: "full", gap: 6, align: "center" }, [
                    ui.text(accountHeadParts.join(" · "), {
                        size: 11, color: "text-weak", grow: 1, shrink: true, truncate: true,
                    }),
                    account.status && account.status !== "fresh"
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
                const usedLimit = window.used != null && window.limit != null
                    ? `${amountText(window.used)} / ${amountText(window.limit)}${window.unit ? " " + window.unit : ""}`
                    : window.used != null
                        ? `${amountText(window.used)}${window.unit ? " " + window.unit : ""}`
                        : window.limit != null
                            ? `${amountText(window.limit)}${window.unit ? " " + window.unit : ""}`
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
                ui.text(amountText(tokens.total), { size: 12, color: "text-base", tabular: true, shrink: false }),
            ]),
        ];
        if (model.provider) {
            children.push(ui.text(model.provider, {
                key: "provider", size: 10, color: "text-weaker", truncate: true,
            }));
        }
        const parts = [];
        if (tokens.input != null) parts.push(`输入 ${amountText(tokens.input)}`);
        if (tokens.output != null) parts.push(`输出 ${amountText(tokens.output)}`);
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
                    sessionChildren.push(ui.row({ key: "total", w: "full", gap: 6, align: "end" }, [
                        ui.text(amountText(tokens.total), {
                            size: 22, weight: "semibold", color: "text-strong", tabular: true,
                        }),
                        ui.text("Token", { size: 11, color: "text-weaker" }),
                    ]));
                    sessionChildren.push(...metricRows(tokens, "session"));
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
                        ui.text(amountText(tokens.total), {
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

    function renderSubagents(view, sid) {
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
                        const used = detail.goal.tokensUsed != null ? amountText(detail.goal.tokensUsed) : "—";
                        const budget = detail.goal.tokenBudget != null ? amountText(detail.goal.tokenBudget) : "—";
                        overview.push(kv("detail-goal-tokens", "目标 Token", `${used} / ${budget}`));
                    }
                    if (detail.updatedAt) overview.push(kv("detail-updated", "更新", dateTimeText(detail.updatedAt)));
                    if (detail.parentThreadId) overview.push(kv("detail-parent", "父会话", detail.parentThreadId, { mono: true, wrap: true, selectable: true }));
                    if (detail.sessionId) {
                        overview.push(ui.row({ key: "detail-open", w: "full", justify: "end", pt: 4 }, [
                            ui.button({
                                key: "open-session", text: "打开子会话", variant: "primary", size: "small",
                                onPress: view.Handler(() => {
                                    if (detail.sessionId) Tabs.Open({ sessionId: detail.sessionId });
                                }),
                            }),
                        ]));
                    }
                    if (detail.previewError) overview.push(errorLine(detail.previewError, "detail-preview-error"));
                    if (overview.length) bodyNodes.push(card("subagent-overview", overview));

                    const tokenChildren = [];
                    if (detail.tokens) {
                        tokenChildren.push(ui.row({ key: "total", w: "full", gap: 6, align: "end" }, [
                            ui.text(amountText(detail.tokens.total), {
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

        const path = `/api/cmc/subagents?session=${Server.EncodeUri(sid)}&limit=50`;
        const res = Server.Resource(path, refresh.Version());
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
                            subagents.selectedChildId = row.id;
                            redraw.Fire();
                        }),
                    }, [
                        ui.row({ key: "row-head", w: "full", gap: 6, align: "center" }, [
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
            approvals.rev, res.status, res.generation,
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
                    const actions = [];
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
                            ui.badge({ key: "kind", text: isQuestion ? "提问" : "审批" }),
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
            return emptyState("请先打开一个 CMC 会话");
        }
        ensureSession(sid);
        const tab = TABS.some((item) => item.id === active.tab) ? active.tab : "huddle";
        let subview;
        if (tab === "huddle") subview = renderHuddle(view, sid);
        else if (tab === "usage") subview = renderUsage(view, sid);
        else if (tab === "subagents") subview = renderSubagents(view, sid);
        else subview = renderApprovals(view, sid);

        return ui.col({ key: "cmc-panel", w: "full", h: "full", minH: 0, fill: "bg-base" }, [
            ui.row({ key: "cmc-topbar", w: "full", minH: 38, px: 12, gap: 6, align: "center" }, [
                ui.text("CMC", { size: 13, weight: "semibold", color: "text-strong", grow: 1 }),
                ...(tab === "huddle" ? [ui.button({
                    key: "huddle-settings", text: "消息设置", size: "small", variant: "ghost",
                    onPress: view.Handler(() => editHuddleSettings().catch(error => Toast.Error("Huddle 设置失败", errorText(error)))),
                })] : []),
                ui.iconButton({
                    key: "refresh-all", icon: "refresh", label: "刷新", size: "small",
                    onPress: view.Handler(() => refreshAll()),
                }),
            ]),
            ui.row({ key: "cmc-tabs", w: "full", px: 12, py: 4, gap: 4, align: "center" }, TABS.map((item) =>
                ui.button({
                    key: `tab-${item.id}`, text: item.label, size: "small",
                    variant: tab === item.id ? "outline" : "ghost",
                    pressed: tab === item.id,
                    onPress: view.Handler(() => setTab(item.id)),
                })
            )),
            ui.divider({ key: "cmc-tab-divider", w: "full" }),
            ui.col({ key: "cmc-content", w: "full", grow: 1, minH: 0 }, [subview]),
        ]);
    }

    ctx.AddPanel({
        id: "cmc",
        title: "CMC",
        description: "Huddle、用量、子代理与审批",
        icon: "comment",
        order: 70,
        width: 340,
        mobile: { title: "CMC", order: 70, kind: "drawer", icon: "comment" },
        render: renderPanel,
    });

    // ---- Commands ----

    ctx.AddCommand({
        id: "huddle",
        title: "打开 CMC Huddle",
        group: "CMC",
        section: "session",
        slash: { name: "cmc-huddle" },
        requiresSession: true,
        run: () => openPanel("huddle"),
    });

    ctx.AddCommand({
        id: "usage",
        title: "查看 CMC 用量",
        group: "CMC",
        section: "session",
        slash: { name: "cmc-usage" },
        requiresSession: true,
        run: () => openPanel("usage"),
    });

    ctx.AddCommand({
        id: "subagents",
        title: "查看 CMC 子代理",
        group: "CMC",
        section: "session",
        slash: { name: "cmc-subagents" },
        requiresSession: true,
        run: () => openPanel("subagents"),
    });

    ctx.AddCommand({
        id: "approvals",
        title: "处理 CMC 审批和提问",
        group: "CMC",
        section: "session",
        slash: { name: "cmc-approvals" },
        run: () => {
            review().catch((error) => Toast.Error("无法处理请求", errorText(error)));
        },
    });

    ctx.AddCommand({
        id: "sessions",
        title: "打开 CMC 会话",
        group: "CMC",
        section: "session",
        slash: { name: "cmc" },
        run: () => {
            choose().catch((error) => Toast.Error("打开 CMC 会话失败", errorText(error)));
        },
    });

    ctx.AddCommand({
        id: "permission",
        title: "设置 CMC 新会话权限",
        group: "CMC",
        section: "session",
        slash: { name: "cmc-permission" },
        run: () => {
            choosePermission().catch((error) => Toast.Error("设置新会话权限失败", errorText(error)));
        },
    });

    // Keep the visible panel current without polling when it is not shown.
    let disposed = false;
    ctx.Disposing.Connect(() => { disposed = true; });
    task.spawn(async () => {
        while (!disposed) {
            await task.wait(10);
            if (disposed) return;
            const session = Sessions.Routed();
            if (!session || typeof session.id !== "string" || !session.id.startsWith("ses_cmc")) continue;
            if (Layout.PanelState("cmc", session.id) !== "visible") continue;
            if (active.tab === "usage") {
                const now = Date.now();
                if (now - usageState.lastPoll < 30000) continue;
                usageState.lastPoll = now;
            }
            refresh.Fire();
        }
    });
});
