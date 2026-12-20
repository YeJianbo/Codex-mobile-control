package com.localcodex.control

import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

internal data class WorkflowViewNode(
    val id: String,
    val title: String,
    val model: String,
    val effort: String = "",
    val status: String,
    val group: String,
    val activity: String,
    val task: String,
    val result: String,
    val error: String,
    val threadId: String = "",
    val acceptance: String = "",
)

internal data class WorkflowViewMessage(val from: String, val to: String, val text: String)

internal data class WorkflowViewState(
    val title: String,
    val projectPath: String,
    val status: String,
    val nodes: List<WorkflowViewNode>,
    val messages: List<WorkflowViewMessage>,
    val error: String,
    // actor-session 只认运行三元组（workflowId/runId/nodeId），精确运行靠这里的 runId。
    val runId: String = "",
    val approvals: List<StudioApproval> = emptyList(),
)

private fun JSONArray?.workflowRows() = (0 until (this?.length() ?: 0)).mapNotNull { this?.optJSONObject(it) }

internal fun JSONObject.workflowView() = WorkflowViewState(
    optString("title"), optString("projectPath"), optString("status"),
    // hidden/visible=false 是后端明确不给用户看的节点（与 Web 同一契约），不进图也不进列表。
    optJSONArray("nodes").workflowRows()
        .filter { !it.optBoolean("hidden", false) && it.optBoolean("visible", true) }
        .map { row ->
        WorkflowViewNode(
            row.optString("nodeId"), row.optString("title"), row.optString("model"), row.optString("effort"), row.optString("status"),
            row.optString("parallelGroup"), row.optString("activity"), row.optString("instruction"),
            row.optString("output"), row.optString("error"),
            row.optString("threadId"), row.optString("acceptance"),
        )
    },
    optJSONArray("messages").workflowRows().map { row ->
        WorkflowViewMessage(row.optString("from"), row.optString("to"), row.optString("text"))
    },
    optString("error"), optString("runId"),
    optJSONArray("approvals").workflowRows().map { it.studioApproval() },
)

@Composable
internal fun NativeWorkflowViewer(
    vm: NativeViewModel,
    workflowId: String,
    runId: String,
    onBack: () -> Unit,
    onDot: (projectPath: String) -> Unit,
    onRunStarted: (runId: String) -> Unit,
    // 核验过的参与者会话进原生完整对话页：调用方负责 vm.openThread 并关掉管理页遮罩；
    // 未接线时本页直接 vm.openThread（管理页遮罩仍在，见接线说明）。
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
) {
    val address = vm.state.address to vm.state.activeAddress
    val connected = vm.state.connected
    val client = vm.client
    val foreground = vm.uiForeground
    val active = LocalManagementPageActive.current
    val scope = rememberCoroutineScope()
    // 与 Dot 面板同一显示名规则：菜单里用当前 Harness 的 Bot 显示名，不把自定义名写进执行身份。
    val context = LocalContext.current
    val botPrefs = remember { context.getSharedPreferences("native", Context.MODE_PRIVATE) }
    val botHarnessId = vm.state.harness.trim()
    val shownBotName = nativeDotBotDisplayName(botHarnessId, nativeDotBotCustomName(botPrefs, botHarnessId)).ifBlank { "Bot" }
    var view by remember(address, workflowId, runId) { mutableStateOf<WorkflowViewState?>(null) }
    var error by remember(address, workflowId, runId) { mutableStateOf("") }
    var revision by remember { mutableIntStateOf(0) }
    var selected by rememberSaveable(workflowId, runId) { mutableStateOf("") }
    var menu by remember { mutableStateOf(false) }
    var editing by remember(workflowId) { mutableStateOf(false) }
    var starting by remember(workflowId) { mutableStateOf(false) }
    // “打开会话”是独立全页：只替换页面内容，图与选中节点留在原地，返回即恢复。
    var actorNode by rememberSaveable(workflowId, runId) { mutableStateOf("") }

    LaunchedEffect(address, client, connected, foreground, active, workflowId, runId, revision) {
        if (!active || !foreground || !connected || client == null) return@LaunchedEffect
        val encoded = URLEncoder.encode(workflowId, "UTF-8")
        val run = URLEncoder.encode(runId, "UTF-8")
        do {
            try {
                view = withContext(Dispatchers.IO) {
                    client.nativeJson("GET", "/api/console-management/workflow-studio/view?workflowId=$encoded&runId=$run").workflowView()
                }
                error = ""
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = failure.message ?: "读取工作流失败"
            }
            if (!nativeChatWorkflowActive(view?.status.orEmpty()) || view?.status == "uncertain") break
            delay(4_000)
        } while (true)
    }

    val listState = key(workflowId, runId) { androidx.compose.foundation.lazy.rememberLazyListState() }
    val actorNodeRow = view?.nodes?.firstOrNull { it.id == actorNode }
    if (actorNodeRow != null) {
        WorkflowActorSessionPage(
            vm = vm,
            workflowId = workflowId,
            runId = view?.runId?.takeIf { it.isNotBlank() } ?: runId,
            title = actorNodeRow.title,
            nodeId = actorNodeRow.id,
            modelLabel = nativeChatWorkflowModel(actorNodeRow.model),
            onBack = { actorNode = "" },
            projectPath = view?.projectPath.orEmpty(),
            model = actorNodeRow.model,
            effort = actorNodeRow.effort,
            expectedThreadId = actorNodeRow.threadId,
            runStatus = view?.status.orEmpty(),
            onOpenThread = onOpenThread,
        )
        return
    }
    NativeManagementPage(
        view?.title.orEmpty().ifBlank { "工作流" },
        "",
        onBack,
        modifier = Modifier.testTag("workflowViewerPage"),
        actions = {
            if (view != null) Box {
                IconButton(onClick = { menu = true }) {
                    ModernIcon(R.drawable.ic_lucide_ellipsis, "工作流选项", Modifier.size(20.dp), NativeInk)
                }
                NativeDropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(onClick = { menu = false; onDot(view?.projectPath.orEmpty()) }) { Text("和 $shownBotName 调整") }
                    DropdownMenuItem(onClick = { menu = false; editing = true }, enabled = connected) { Text("手动调整") }
                    if (!nativeChatWorkflowActive(view?.status.orEmpty())) DropdownMenuItem(onClick = {
                        val gateway = client ?: return@DropdownMenuItem
                        menu = false
                        starting = true
                        scope.launch {
                            try {
                                val run = withContext(Dispatchers.IO) {
                                    gateway.nativeJson("POST", "/api/console-management/workflow-studio/runs/start", JSONObject().put("workflowId", workflowId))
                                }
                                onRunStarted(run.getString("id"))
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (failure: Exception) {
                                error = failure.message ?: "启动工作流失败"
                            } finally {
                                starting = false
                            }
                        }
                    }, enabled = connected && !starting && view?.nodes?.isNotEmpty() == true) { Text("开始执行") }
                }
            }
            ChromeButton(R.drawable.ic_lucide_x, "关闭", onBack)
        },
        pinnedContent = {
            val current = view
            if (current != null) {
                val done = current.nodes.count { it.status == "completed" }
                val statusLabel = if (current.status == "running") "运行中" else nativeChatWorkflowLabel(current.status)
                NativeGlassSurface(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                    shape = Radius.Chip,
                    kind = NativeGlassKind.PANEL,
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            Modifier.size(7.dp).clip(CircleShape)
                                .background(studioStatusColor(current.status)),
                        )
                        Text(statusLabel, Modifier.weight(1f), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = NativeInk)
                        if (current.nodes.isNotEmpty()) Text("$done/${current.nodes.size} 步", fontSize = 12.sp, color = NativeMuted)
                    }
                }
            }
        },
    ) {
        NativeBackdropScrollMotion { 31 * listState.firstVisibleItemIndex + listState.firstVisibleItemScrollOffset }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth().testTag("workflowViewerList"),
            state = listState,
            contentPadding = nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp)),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val current = view
            if (!connected || error.isNotBlank()) {
                item {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(if (!connected) "未连接网关" else error, Modifier.weight(1f), color = NativeMuted, fontSize = 13.sp)
                        if (connected) TextButton(onClick = { revision++ }) { Text("重试") }
                    }
                }
            }
            if (current == null) {
                if (connected && error.isBlank()) item {
                    Box(Modifier.fillMaxWidth().padding(vertical = 24.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    }
                }
                return@LazyColumn
            }
            if (current.error.isNotBlank()) item {
                Text(current.error, color = MaterialTheme.colors.error, fontSize = 13.sp, lineHeight = 19.sp)
            }
            item {
                // 详情在节点内展开：再点一次同节点（或右上角收起）回到纯图。
                WorkflowViewGraph(current.nodes, selected) { nodeId ->
                    selected = if (selected == nodeId) "" else nodeId
                }
            }
            if (selected.isNotBlank()) {
                item(key = "node-detail:$selected") {
                    WorkflowNodeDetail(
                        vm, workflowId, current.runId.ifBlank { runId }, current, selected,
                        onOpenSession = { actorNode = it },
                    ) { selected = "" }
                }
            }
            if (current.nodes.isNotEmpty()) item {
                WorkflowViewerAgents(current.nodes, selected) { nodeId ->
                    selected = if (selected == nodeId) "" else nodeId
                }
            }
            if (current.messages.isNotEmpty()) item {
                OutlinedButton(
                    onClick = { selected = "all-messages" },
                    modifier = Modifier.fillMaxWidth().testTag("workflowViewerMessages"),
                ) {
                    Text("协作消息 · ${current.messages.size}")
                }
            }
        }
    }

    val current = view
    if (editing && client != null) NativeWorkflowEditSheet(client, workflowId) { saved ->
        editing = false
        if (saved) revision++
    }
}

/**
 * 节点内详情：点图上节点就在图下方原地展开（再点同节点或右上角收起），
 * 不盖住整张图。参与者会话是独立全页（WorkflowActorSessionPage），返回恢复本图。
 * 双方消息沿用既有气泡 + Markdown 渲染（WorkflowMessageBubble）。
 */
@Composable
private fun WorkflowNodeDetail(
    vm: NativeViewModel,
    workflowId: String,
    runId: String,
    view: WorkflowViewState,
    selectedId: String,
    onOpenSession: (String) -> Unit,
    onClose: () -> Unit,
) {
    val chosen = view.nodes.firstOrNull { it.id == selectedId }
    val titles = remember(view.nodes) { view.nodes.associate { it.id to it.title.ifBlank { it.id } } }
    val relevantMessages = view.messages.filter { chosen == null || it.from == chosen.id || it.to == chosen.id }
    val distinctSenders = remember(relevantMessages) { relevantMessages.map { it.from }.distinct() }
    Surface(
        modifier = Modifier.fillMaxWidth().testTag("workflowNodeDetail"),
        shape = Radius.Card,
        color = NativeWash,
        elevation = 0.dp,
    ) {
        Column(
            Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    chosen?.title?.ifBlank { "步骤详情" } ?: "协作消息",
                    Modifier.weight(1f),
                    fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = NativeInk,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                TextButton(onClick = onClose, modifier = Modifier.testTag("workflowNodeClose")) { Text("收起") }
            }
            if (chosen != null) {
                    val meta = listOfNotNull(
                        nativeChatWorkflowNodeLabel(chosen.status),
                        nativeChatWorkflowModel(chosen.model).takeIf(String::isNotBlank),
                    ).joinToString(" · ")
                    Text(meta, fontSize = 12.sp, color = studioStatusColor(chosen.status))
                    if (chosen.activity.isNotBlank() && (chosen.status == "running" || chosen.status == "waiting_approval")) {
                        Text(chosen.activity, fontSize = 13.sp, color = NativeMuted)
                    }
                    if (chosen.acceptance.isNotBlank()) {
                        Text("验收：" + chosen.acceptance, fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted)
                    }
                    // 只读会话按 workflowId/runId/nodeId 经本机控制台授权读取：
                    // 不走普通 sidebar（隐藏步骤会话在那里不可见），不扩大普通会话权限。
                    if (chosen.threadId.isNotBlank()) {
                        TextButton(
                            onClick = { onOpenSession(chosen.id) },
                            modifier = Modifier.testTag("workflowNodeOpenSession"),
                        ) { Text("打开会话") }
                    }
                    if (chosen.task.isNotBlank()) {
                        Column(
                            Modifier.fillMaxWidth().clip(Radius.Field).background(MaterialTheme.colors.surface).padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("任务", fontSize = 11.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
                            NativeRichText(vm, chosen.task)
                        }
                    }
                    if (chosen.error.isNotBlank()) {
                        Text(chosen.error, fontSize = 13.sp, lineHeight = 19.sp, color = MaterialTheme.colors.error)
                    }
                    if (chosen.result.isNotBlank()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("输出", fontSize = 11.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
                            NativeRichText(vm, chosen.result)
                        }
                    }
                }
                if (relevantMessages.isNotEmpty()) {
                    if (chosen != null) Text("协作消息", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        relevantMessages.forEach { message ->
                            val sender = titles[message.from] ?: message.from
                            val receiver = titles[message.to] ?: message.to
                            val outgoing = if (chosen != null) message.from == chosen.id else (distinctSenders.indexOf(message.from) % 2 == 1)
                            WorkflowMessageBubble(vm, sender, receiver, outgoing, message.text)
                        }
                    }
                }
        }
    }
}

private val WORKFLOW_ACTOR_ACTIVE_STATES = setOf("running", "waiting_approval", "starting")
private const val WORKFLOW_ACTOR_REFRESH_MS = 4_000L

/** 核验通过的参与者真实会话：threadId 来自 actor-session 成功响应，不是只读快照拼的 id。 */
internal data class WorkflowActorThreadTarget(
    val threadId: String,
    val title: String,
    val projectPath: String,
    val status: String = "",
    val model: String = "",
    val effort: String = "",
)

/**
 * 打开原生会话的记录：Harness 由节点模型推导（AGY 桌面/CLI 分开），项目用工作流项目路径，
 * 让 openThread 落到正确项目与模型目录；模型为空时不强塞 harness，沿用 threadId 前缀推导。
 */
internal fun workflowActorThreadRecord(target: WorkflowActorThreadTarget): ThreadRecord = ThreadRecord(
    id = target.threadId,
    projectPath = target.projectPath,
    title = target.title.ifBlank { "会话" },
    status = target.status,
    harness = if (target.model.isBlank()) "" else nativeAgent(target.model),
)

/**
 * 先把节点自己的模型/档位写进本机 thread 偏好（openThread 正是从这里选模型），
 * 只在模型仍在当前目录、档位仍在该模型档位表时写，不猜默认值；随后走接线回调或直接 openThread。
 */
internal fun openWorkflowActorThread(
    context: Context,
    vm: NativeViewModel,
    onOpenThread: ((ThreadRecord) -> Unit)?,
    target: WorkflowActorThreadTarget,
) {
    val record = workflowActorThreadRecord(target)
    val model = vm.state.models.firstOrNull { it.id == target.model }
    if (model != null) {
        val prefs = context.getSharedPreferences("native", Context.MODE_PRIVATE)
        val editor = prefs.edit().putString("thread:${target.threadId}:model", target.model)
        if (target.effort.isNotBlank() && target.effort in model.efforts) {
            editor.putString("thread:${target.threadId}:effort", target.effort)
        }
        editor.apply()
    }
    if (onOpenThread != null) onOpenThread(record) else vm.openThread(record)
}

/** 工作流已结束才允许把隐藏会话转入聊天；运行中/待确认/未运行都不可接管。 */
internal fun workflowActorTransferEnded(status: String): Boolean =
    status.isNotBlank() && !studioRunActive(status)

/**
 * 点击“转到聊天”才走的转入：先用 actor-session 核验真实 threadId，再 POST
 * open-workflow 请网关在工作流已结束后手动解除隐藏；返回 id 必须与核验 id
 * 一致才算成功。只被点击触发，绝不自动调用；仅查看快照不会调到这里。
 */
internal suspend fun transferWorkflowActorThread(
    client: GatewayClient,
    workflowId: String,
    runId: String,
    nodeId: String,
    expectedThreadId: String,
): Result<String> = try {
    val verified = withContext(Dispatchers.IO) {
        client.nativeJson(
            "GET",
            "/api/console-management/workflow-studio/actor-session" +
                "?workflowId=${URLEncoder.encode(workflowId, "UTF-8")}" +
                "&runId=${URLEncoder.encode(runId, "UTF-8")}" +
                "&nodeId=${URLEncoder.encode(nodeId, "UTF-8")}",
        )
    }
    val threadId = verified.optString("threadId")
    if (threadId.isBlank() || (expectedThreadId.isNotBlank() && threadId != expectedThreadId)) {
        error("会话核验未通过，无法转入聊天")
    }
    if (verified.optString("status") in WORKFLOW_ACTOR_ACTIVE_STATES) {
        error("工作流结束后可转入聊天")
    }
    val opened = withContext(Dispatchers.IO) {
        client.nativeJson(
            "POST",
            "/api/threads/${android.net.Uri.encode(threadId)}/open-workflow",
            JSONObject().put("runId", runId).put("nodeId", nodeId),
        )
    }
    if (!opened.optBoolean("ok", false)) {
        error(opened.optString("error").ifBlank { "工作流尚未结束，暂不能转入聊天" })
    }
    val returned = opened.optString("threadId")
    if (returned.isBlank() || returned != threadId) error("转入聊天返回的会话不一致")
    Result.success(returned)
} catch (cancelled: CancellationException) {
    throw cancelled
} catch (failure: Exception) {
    Result.failure(failure)
}

/**
 * 参与者的独立全页只读快照：从图/节点详情打开，返回恢复原 workflow/run 与图。
 * 数据只走 actor-session 三元组校验（见 WorkflowActorSessionContent），不进普通
 * 列表；快照本身只读，点击“转到聊天”核验并转入后才可打开原生完整会话。
 */
@Composable
internal fun WorkflowActorSessionPage(
    vm: NativeViewModel,
    workflowId: String,
    runId: String,
    title: String,
    nodeId: String,
    modelLabel: String,
    onBack: () -> Unit,
    projectPath: String = "",
    model: String = "",
    effort: String = "",
    expectedThreadId: String = "",
    runStatus: String = "",
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
) {
    NativeManagementPage(
        title.ifBlank { "会话" },
        "",
        onBack,
        modifier = Modifier.testTag("workflowActorPage"),
        actions = {
            ChromeButton(R.drawable.ic_lucide_x, "返回", onBack)
        },
    ) {
        key(nodeId) {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                    .padding(nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp))),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (modelLabel.isNotBlank()) Text(modelLabel, fontSize = 12.sp, color = NativeMuted)
                WorkflowActorSessionContent(
                    vm, workflowId, runId, nodeId,
                    expectedThreadId = expectedThreadId,
                    runStatus = runStatus,
                    title = title,
                    projectPath = projectPath,
                    model = model,
                    effort = effort,
                    onOpenThread = onOpenThread,
                )
            }
        }
    }
}

private data class WorkflowActorEvent(val kind: String, val text: String, val status: String = "")

/**
 * actor-session 事件投影，与 Web 同一规则：只取用户消息与助手终稿/快照，
 * 流式增量不重复渲染；非完成的回合状态单独成行，不混进正文。
 */
private fun JSONObject.workflowActorEvents(): List<WorkflowActorEvent> =
    optJSONArray("events").workflowRows().mapNotNull { event ->
        val type = event.optString("type")
        val text = event.optString("text")
        when {
            type == "user.message" && text.isNotBlank() -> WorkflowActorEvent("user", text)
            type == "message.delta" && text.isNotBlank() &&
                (event.optBoolean("textComplete") || event.optBoolean("textSnapshot") || event.optString("itemId").isBlank()) ->
                WorkflowActorEvent("assistant", text)
            type == "turn.completed" && event.optString("status").isNotBlank() && event.optString("status") != "completed" ->
                WorkflowActorEvent("status", "", event.optString("status"))
            else -> null
        }
    }

/**
 * 一步的真实运行会话快照，只读。授权只认运行三元组（workflowId/runId/nodeId）：
 * 请求经既有本机控制台认证通道读 25818 的 actor-session，服务端按三元组
 * 核对节点归属后才返回其 thread 事件与真实 threadId。成功响应里返回的
 * threadId 与节点记录一致才算核验通过；工作流已结束时页面给出“转到聊天”，
 * 点击后重新核验并调 open-workflow 转入原生页手动发消息，运行中只提示结束后
 * 可转入；普通列表保持隔离，不拿返回 id 去查普通 sidebar。
 */
@Composable
internal fun WorkflowActorSessionContent(
    vm: NativeViewModel,
    workflowId: String,
    runId: String,
    nodeId: String,
    expectedThreadId: String = "",
    runStatus: String = "",
    title: String = "",
    projectPath: String = "",
    model: String = "",
    effort: String = "",
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
) {
    val context = LocalContext.current
    val client = vm.client
    val scope = rememberCoroutineScope()
    var loading by remember(workflowId, runId, nodeId) { mutableStateOf(true) }
    var error by remember(workflowId, runId, nodeId) { mutableStateOf("") }
    var hasMore by remember(workflowId, runId, nodeId) { mutableStateOf(false) }
    var events by remember(workflowId, runId, nodeId) { mutableStateOf(emptyList<WorkflowActorEvent>()) }
    var revision by remember(workflowId, runId, nodeId) { mutableIntStateOf(0) }
    // 最近一次成功响应的真实 threadId 与状态；与节点记录不一致就不给原生入口。
    var verifiedThreadId by remember(workflowId, runId, nodeId) { mutableStateOf("") }
    var actorStatus by remember(workflowId, runId, nodeId) { mutableStateOf("") }
    // “转到聊天”只在点击时发核验+转入请求；进行中防双击，失败只在本页提示。
    var transferring by remember(workflowId, runId, nodeId) { mutableStateOf(false) }
    var transferError by remember(workflowId, runId, nodeId) { mutableStateOf("") }
    LaunchedEffect(client, workflowId, runId, nodeId, revision) {
        if (workflowId.isBlank() || runId.isBlank() || nodeId.isBlank()) {
            loading = false
            error = "缺少运行记录，无法读取会话"
            return@LaunchedEffect
        }
        if (client == null) {
            loading = false
            error = "未连接电脑"
            return@LaunchedEffect
        }
        loading = true
        error = ""
        // 这一步还在跑就周期重读同一 actor 的会话；终稿/快照投影天然去重，
        // 不会把同一句话叠出来。离开页面即随组合取消，返回后整图还在原地。
        // 刷新失败时保留已读内容，只在首读失败时报错（可点重试）。
        var status = ""
        while (true) {
            try {
                val data = withContext(Dispatchers.IO) {
                    client.nativeJson(
                        "GET",
                        "/api/console-management/workflow-studio/actor-session" +
                            "?workflowId=${URLEncoder.encode(workflowId, "UTF-8")}" +
                            "&runId=${URLEncoder.encode(runId, "UTF-8")}" +
                            "&nodeId=${URLEncoder.encode(nodeId, "UTF-8")}",
                    )
                }
                status = data.optString("status")
                actorStatus = status
                val returnedThreadId = data.optString("threadId")
                verifiedThreadId = returnedThreadId.takeIf {
                    it.isNotBlank() && (expectedThreadId.isBlank() || it == expectedThreadId)
                }.orEmpty()
                events = data.workflowActorEvents()
                hasMore = data.optBoolean("hasMore")
                error = ""
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (events.isEmpty()) {
                    error = failure.message ?: "读取会话失败"
                    verifiedThreadId = ""
                }
            }
            loading = false
            if (status !in WORKFLOW_ACTOR_ACTIVE_STATES) break
            delay(WORKFLOW_ACTOR_REFRESH_MS)
        }
        loading = false
    }
    Column(
        Modifier.fillMaxWidth().testTag("workflowActorSession"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (loading) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                Text("正在读取会话…", fontSize = 13.sp, color = NativeMuted)
            }
        } else if (error.isNotBlank()) {
            Text(error, fontSize = 13.sp, lineHeight = 19.sp, color = MaterialTheme.colors.error)
            TextButton(onClick = { revision++ }) { Text("重试") }
        } else {
            // 核验成功且工作流已结束才给“转到聊天”：点击才重新核验+调 open-workflow，
            // 成功且返回同一 id 才进原生完整对话页；运行中不能接管，只提示结束后可转入。
            // 不主动发任何消息，用户在原生完整对话页自己发。
            if (verifiedThreadId.isNotBlank()) {
                val canTransfer = workflowActorTransferEnded(runStatus) &&
                    actorStatus !in WORKFLOW_ACTOR_ACTIVE_STATES
                if (canTransfer) {
                    Button(
                        onClick = {
                            if (!transferring) {
                                val api = client
                                if (api == null) {
                                    transferError = "未连接电脑"
                                } else {
                                    transferring = true
                                    transferError = ""
                                    scope.launch {
                                        val result = transferWorkflowActorThread(
                                            api, workflowId, runId, nodeId, verifiedThreadId,
                                        )
                                        transferring = false
                                        result.onSuccess { threadId ->
                                            openWorkflowActorThread(
                                                context, vm, onOpenThread,
                                                WorkflowActorThreadTarget(
                                                    threadId = threadId,
                                                    title = title,
                                                    projectPath = projectPath,
                                                    status = actorStatus,
                                                    model = model,
                                                    effort = effort,
                                                ),
                                            )
                                        }.onFailure {
                                            transferError = it.message ?: "转入聊天失败"
                                        }
                                    }
                                }
                            }
                        },
                        enabled = !transferring,
                        modifier = Modifier.fillMaxWidth().testTag("workflowActorTransferToChat"),
                    ) { Text(if (transferring) "转入中…" else "转到聊天") }
                    if (transferError.isNotBlank()) Text(
                        transferError, fontSize = 12.sp, color = MaterialTheme.colors.error,
                    )
                } else {
                    Text("工作流结束后可转入聊天", fontSize = 12.sp, color = NativeMuted)
                }
            }
            if (hasMore) Text("仅最近 20 轮", fontSize = 11.sp, color = NativeMuted)
            if (events.isEmpty()) Text("暂无会话内容。", fontSize = 13.sp, color = NativeMuted)
            events.forEachIndexed { index, event ->
                when (event.kind) {
                    "user" -> WorkflowActorBubble(vm, "你", true, event.text, "workflowActorMessage:$index")
                    "assistant" -> WorkflowActorBubble(vm, "子代理", false, event.text, "workflowActorMessage:$index")
                    else -> Row(
                        Modifier.testTag("workflowActorStatus:$index"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            Modifier.size(7.dp).clip(CircleShape)
                                .background(MaterialTheme.colors.error),
                        )
                        Text(
                            nativeChatWorkflowNodeLabel(event.status),
                            fontSize = 12.sp,
                            color = MaterialTheme.colors.error,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkflowActorBubble(
    vm: NativeViewModel,
    label: String,
    outgoing: Boolean,
    text: String,
    tag: String,
) {
    Box(
        Modifier.fillMaxWidth().testTag(tag),
        contentAlignment = if (outgoing) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(0.92f),
            shape = Radius.Card,
            color = if (outgoing) NativeAccent.copy(alpha = 0.08f) else NativeWash,
            border = if (outgoing) BorderStroke(1.dp, NativeAccent.copy(alpha = 0.22f)) else null,
            elevation = 0.dp,
        ) {
            Column(
                Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    label, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                    color = if (outgoing) NativeAccent else NativeInk,
                )
                NativeRichText(vm, text)
            }
        }
    }
}

@Composable
internal fun WorkflowMessageBubble(
    vm: NativeViewModel,
    senderName: String,
    receiverName: String,
    outgoing: Boolean,
    text: String,
) {
    Box(Modifier.fillMaxWidth(), contentAlignment = if (outgoing) Alignment.CenterEnd else Alignment.CenterStart) {
        Surface(
            modifier = Modifier.fillMaxWidth(0.92f),
            shape = Radius.Card,
            color = if (outgoing) NativeAccent.copy(alpha = 0.08f) else NativeWash,
            border = if (outgoing) BorderStroke(1.dp, NativeAccent.copy(alpha = 0.22f)) else null,
            elevation = 0.dp,
        ) {
            Column(
                Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        senderName, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                        color = if (outgoing) NativeAccent else NativeInk,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                    )
                    ModernIcon(R.drawable.ic_lucide_arrow_right, null, Modifier.size(11.dp), NativeMuted)
                    Text(
                        receiverName, fontSize = 11.sp, color = NativeMuted,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                    )
                }
                NativeRichText(vm, text)
            }
        }
    }
}

@Composable
private fun NativeWorkflowEditSheet(client: GatewayClient, workflowId: String, onClose: (Boolean) -> Unit) {
    val scope = rememberCoroutineScope()
    var definition by remember(workflowId) { mutableStateOf<JSONObject?>(null) }
    var updatedAt by remember(workflowId) { mutableStateOf("") }
    var title by remember(workflowId) { mutableStateOf("") }
    var steps by remember(workflowId) { mutableStateOf(emptyList<JSONObject>()) }
    var selected by remember(workflowId) { mutableStateOf(0) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(client, workflowId) {
        try {
            val encoded = URLEncoder.encode(workflowId, "UTF-8")
            val draft = withContext(Dispatchers.IO) {
                client.nativeJson("GET", "/api/console-management/workflow-studio/view?workflowId=$encoded&draft=1")
            }
            definition = draft.getJSONObject("definition")
            updatedAt = draft.getString("updatedAt")
            title = definition?.optString("title").orEmpty()
            steps = definition?.optJSONArray("steps").workflowRows()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            error = failure.message ?: "读取步骤失败"
        }
    }
    fun updateStep(field: String, value: String) {
        steps = steps.mapIndexed { index, step -> if (index == selected) JSONObject(step.toString()).put(field, value) else step }
    }
    Sheet("调整工作流", { if (!saving) onClose(false) }) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (error.isNotBlank()) Text(error, fontSize = 13.sp, color = MaterialTheme.colors.error)
            val base = definition
            if (base == null) {
                if (error.isBlank()) CircularProgressIndicator(Modifier.size(22.dp))
                return@Column
            }
            OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("名称") }, singleLine = true, enabled = !saving)
            steps.forEachIndexed { index, step ->
                TextButton(onClick = { selected = index }, enabled = !saving) {
                    Text("${index + 1}. ${step.optString("title").ifBlank { "步骤" }}", color = if (selected == index) MaterialTheme.colors.primary else NativeInk)
                }
            }
            steps.getOrNull(selected)?.let { step ->
                OutlinedTextField(step.optString("title"), { updateStep("title", it) }, Modifier.fillMaxWidth(), label = { Text("步骤名称") }, singleLine = true, enabled = !saving)
                OutlinedTextField(step.optString("instruction"), { updateStep("instruction", it) }, Modifier.fillMaxWidth(), label = { Text("要做什么") }, minLines = 2, enabled = !saving)
                OutlinedTextField(step.optString("acceptance"), { updateStep("acceptance", it) }, Modifier.fillMaxWidth(), label = { Text("完成条件") }, enabled = !saving)
            }
            Button(onClick = {
                saving = true
                error = ""
                scope.launch {
                    try {
                        val edited = JSONObject(base.toString()).put("title", title.trim()).put("steps", JSONArray(steps))
                        val body = JSONObject().put("id", workflowId).put("definition", edited).put("expectedUpdatedAt", updatedAt)
                        withContext(Dispatchers.IO) { client.nativeJson("POST", "/api/console-management/workflow-studio/workflows/save", body) }
                        onClose(true)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        error = failure.message ?: "保存失败"
                    } finally {
                        saving = false
                    }
                }
            }, enabled = !saving && title.isNotBlank() && steps.isNotEmpty() && steps.all { it.optString("instruction").isNotBlank() }) {
                Text(if (saving) "保存中" else "保存下次执行的流程")
            }
        }
    }
}

/**
 * Agent 列表：流程图之外的一览。每行先回答谁在执行（模型）、现在什么状态、
 * 正在做什么；点一行与点图中节点同路数，打开同一步详情（会话入口在详情里）。
 */
@Composable
private fun WorkflowViewerAgents(nodes: List<WorkflowViewNode>, selectedId: String, onSelect: (String) -> Unit) {
    Column(
        Modifier.fillMaxWidth().testTag("workflowViewerAgents"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            "Agent · ${nodes.size}",
            fontSize = 12.sp, fontWeight = FontWeight.Medium, color = NativeMuted,
        )
        nodes.forEach { node ->
            val running = node.status == "running" || node.status == "waiting_approval"
            val tone = studioStatusColor(node.status)
            val meta = listOfNotNull(
                nativeChatWorkflowModel(node.model).takeIf(String::isNotBlank),
                nativeChatWorkflowNodeLabel(node.status),
            ).joinToString(" · ")
            Surface(
                modifier = Modifier.fillMaxWidth().clip(Radius.Card)
                    .clickable { onSelect(node.id) }.testTag("workflowViewerAgent:${node.id}"),
                shape = Radius.Card,
                color = if (node.id == selectedId) NativeAccent.copy(alpha = 0.08f) else NativeWash,
                border = if (node.id == selectedId) BorderStroke(1.5.dp, NativeAccent) else null,
                elevation = 0.dp,
            ) {
                Row(
                    Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(tone))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            node.title.ifBlank { "步骤" },
                            fontSize = 13.sp,
                            fontWeight = if (running) FontWeight.SemiBold else FontWeight.Medium,
                            color = NativeInk, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        if (meta.isNotBlank()) Text(meta, fontSize = 11.sp, color = tone, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (running && node.activity.isNotBlank()) {
                            Text(node.activity, fontSize = 11.sp, color = NativeMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    ModernIcon(R.drawable.ic_lucide_chevron_right, null, Modifier.size(14.dp), NativeMuted)
                }
            }
        }
    }
}

@Composable
private fun WorkflowViewGraph(nodes: List<WorkflowViewNode>, selectedId: String, onSelect: (String) -> Unit) {
    val phases = remember(nodes) {
        val rows = mutableListOf<MutableList<WorkflowViewNode>>()
        for (node in nodes) {
            val previous = rows.lastOrNull()
            if (node.group.isNotBlank() && previous != null && previous.first().group == node.group) previous.add(node)
            else rows.add(mutableListOf(node))
        }
        rows
    }
    Column(Modifier.fillMaxWidth().testTag("workflowViewerGraph"), horizontalAlignment = Alignment.CenterHorizontally) {
        phases.forEachIndexed { index, phase ->
            if (index > 0) {
                Box(Modifier.width(1.5.dp).height(10.dp).background(NativeMuted.copy(alpha = .28f)))
                ModernIcon(R.drawable.ic_lucide_arrow_down, null, Modifier.size(14.dp), NativeMuted.copy(alpha = .65f))
                Spacer(Modifier.height(4.dp))
            }
            if (phase.size > 1) {
                Text(
                    "并行 · 同时执行 ${phase.size} 步",
                    Modifier.padding(bottom = 4.dp).clip(Radius.Chip).background(NativeWash)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                    fontSize = 11.sp, color = NativeMuted,
                )
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                phase.forEach { node ->
                    val running = node.status == "running" || node.status == "waiting_approval"
                    val chosen = node.id == selectedId
                    val tone = studioStatusColor(node.status)
                    val border = when {
                        chosen -> BorderStroke(1.5.dp, NativeAccent)
                        running -> BorderStroke(1.dp, tone.copy(alpha = .45f))
                        node.status == "failed" -> BorderStroke(1.dp, MaterialTheme.colors.error.copy(alpha = .45f))
                        else -> null
                    }
                    Surface(
                        modifier = Modifier.weight(1f).clip(Radius.Card)
                            .clickable { onSelect(node.id) }.testTag("workflowGraphNode:${node.id}"),
                        shape = Radius.Card,
                        color = if (running) tone.copy(alpha = .08f) else NativeWash,
                        border = border,
                        elevation = 0.dp,
                    ) {
                        Column(
                            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(Modifier.size(7.dp).clip(CircleShape).background(tone))
                                Text(
                                    node.title.ifBlank { "步骤" },
                                    Modifier.weight(1f),
                                    fontSize = 13.sp,
                                    fontWeight = if (running || chosen) FontWeight.SemiBold else FontWeight.Medium,
                                    color = NativeInk,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text(nativeChatWorkflowNodeLabel(node.status), fontSize = 11.sp, color = tone)
                            // 模型分工直接写在节点上：不用点开就知道这一步谁在跑。
                            val modelLabel = nativeChatWorkflowModel(node.model)
                            if (modelLabel.isNotBlank()) {
                                Text(modelLabel, fontSize = 11.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            if (running && node.activity.isNotBlank()) {
                                Text(node.activity, fontSize = 11.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            }
        }
    }
}
