package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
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

/**
 * 自有工作流的编排与运行。协议见 components/local-console/src/workflow-studio.mjs：
 * 服务端持有工作流、定义与运行，手机只提交意图并显示结果。页面按 workflowId
 * 恢复，离开或断线不会重发创建、生成或启动；生成和运行是两个明确的阶段，
 * 计划确认（apply）之后才出现「开始执行」。
 */
@Composable
internal fun ColumnScope.NativeWorkflowStudio(
    vm: NativeViewModel,
    connected: Boolean,
    active: Boolean,
    foreground: Boolean,
    newRequest: Int,
    // 目标来自项目列表：选中的工作流和要展开的那条运行。
    focusWorkflowId: String = "",
    focusRunId: String = "",
    onOpenWorkflow: ((String) -> Unit)? = null,
    // 标题栏刷新/返回与空态新建走信号进来；当前层（list/create/detail）报给外层
    // 决定标题与返回目标。草稿与选择仍在本组件内，不复制到外层。
    refreshRequest: Int = 0,
    exitRequest: Int = 0,
    onRequestCreate: () -> Unit = {},
    onModeChange: (String) -> Unit = {},
    // 核验过的参与者会话进原生完整对话页：调用方负责 vm.openThread 并关掉管理页遮罩；
    // 未接线时本页直接 vm.openThread（管理页遮罩仍在，见接线说明）。
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
    openNativeRuns: () -> Unit,
) {
    val client = vm.client
    var catalog by remember(client) { mutableStateOf(StudioCatalog()) }
    var workflows by remember(client) { mutableStateOf(emptyList<StudioWorkflow>()) }
    var selectedId by rememberSaveable(focusWorkflowId) { mutableStateOf(focusWorkflowId) }
    var selected by remember(client) { mutableStateOf<StudioWorkflow?>(null) }
    var chat by remember(client) { mutableStateOf<StudioChat?>(null) }
    var chatError by remember(client) { mutableStateOf("") }
    var run by remember(client) { mutableStateOf<StudioRun?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadError by remember(client) { mutableStateOf("") }
    var revision by remember { mutableIntStateOf(0) }
    var error by remember { mutableStateOf("") }
    var generating by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var formSeeded by remember { mutableStateOf(false) }
    // 同一个意图的重试要复用 requestId：服务端据此去重，避免重复提交生成。
    var chatRequestId by remember { mutableStateOf("") }
    var generateRequestId by remember { mutableStateOf("") }
    var pendingRunFocus by remember(focusRunId) { mutableStateOf(focusRunId) }
    // 创作页只在点「新建」后出现，绝不常驻列表；离开创作页回到列表时
    // 未提交的任务描述留在 createDescription 里，再进来接着写。
    var creating by rememberSaveable { mutableStateOf(false) }
    // 列表里每条工作流最近一次运行的真实状态：只记服务端返回过的状态，
    // 没有运行记录时不显示，不拿默认值充数。
    var listRunStatus by remember(client) { mutableStateOf(emptyMap<String, String>()) }
    // 轨迹里“打开会话”是独立全页：置位后整页只显示该 actor 的只读会话，返回恢复运行轨迹。
    var studioActorNode by rememberSaveable(selectedId, run?.id) { mutableStateOf("") }

    val project = rememberSaveable { mutableStateOf("") }
    val coordinatorModel = rememberSaveable { mutableStateOf("") }
    val coordinatorEffort = rememberSaveable { mutableStateOf("") }
    val executorModel = rememberSaveable { mutableStateOf("") }
    val executorEffort = rememberSaveable { mutableStateOf("") }
    val permission = rememberSaveable { mutableStateOf("auto") }
    val description = rememberSaveable { mutableStateOf("") }
    // 新建任务的描述与详情页给协调器发消息共用一个输入框是历史问题：
    // 打开哪条工作流都会把它的目标写进来，再回新建页就成了历史提示词。
    // 创作描述单独存：新建页永远从这里的草稿开始，默认空白。
    val createDescription = rememberSaveable { mutableStateOf("") }

    /** 退回工作流列表：清详情层状态，但创作草稿和设置选择原样保留。 */
    fun backToList() {
        creating = false
        selected = null
        selectedId = ""
        chat = null
        run = null
        description.value = ""
        chatError = ""
        error = ""
        chatRequestId = ""
        generateRequestId = ""
        generating = false
        busy = false
        studioActorNode = ""
    }

    val scope = rememberCoroutineScope()

    fun request(action: String, body: JSONObject?): Result<JSONObject> = try {
        Result.success(
            client?.let {
                if (body == null) it.nativeJson("GET", STUDIO_ROUTE + action)
                else it.nativeJson("POST", STUDIO_ROUTE + action, body)
            } ?: error("未连接电脑"),
        )
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        Result.failure(failure)
    }

    // 目录与工作流列表。进入页面、手动刷新或新建后重读。
    LaunchedEffect(client, connected, active, revision) {
        if (!active) return@LaunchedEffect
        loading = true
        loadError = ""
        if (!connected) {
            loading = false
            return@LaunchedEffect
        }
        // 只有用户明确打开过某条工作流时才按 id 恢复；首次进入不自动打开，
        // 已有工作流排在最前（点进去就是它的图），新建表单在下面。
        val query = selectedId.takeIf(String::isNotBlank)?.let { "?workflowId=" + it.encode() } ?: ""
        val result = withContext(Dispatchers.IO) { request("bootstrap$query", null) }
        result.onSuccess { json ->
            val loaded = json.studioBootstrap()
            catalog = loaded.catalog
            workflows = loaded.workflows
            if (selectedId.isNotBlank()) {
                selected = loaded.selected
                if (loaded.selected == null) selectedId = ""
            }
            if (!formSeeded) {
                formSeeded = true
                project.value = loaded.catalog.projects.firstOrNull()?.path.orEmpty()
                coordinatorModel.value = loaded.catalog.coordinator?.id.orEmpty()
                coordinatorEffort.value = loaded.catalog.coordinator?.defaultEffort.orEmpty()
                executorModel.value = loaded.catalog.executor?.id.orEmpty()
                executorEffort.value = loaded.catalog.executor?.defaultEffort.orEmpty()
            }
            // 只有用户明确选中了某条工作流（详情/深链）才按它的设置回填编辑区；
            // 列表层 bootstrap 带回服务端第一条，不能拿它污染新建页的字段与描述。
            if (selectedId.isNotBlank()) loaded.selected?.let { workflow ->
                project.value = workflow.projectPath
                coordinatorModel.value = workflow.coordinatorModel
                coordinatorEffort.value = workflow.coordinatorEffort
                executorModel.value = workflow.executorModel
                executorEffort.value = workflow.executorEffort
                permission.value = workflow.permission.ifBlank { "auto" }
                description.value = workflow.goal
            }
        }.onFailure { loadError = it.message ?: "读取工作流失败" }
        loading = false
    }

    // 选中工作流的对话与最近一次运行；按 id 恢复，不依赖本地缓存。
    LaunchedEffect(client, connected, active, selectedId) {
        if (!active || selectedId.isBlank()) return@LaunchedEffect
        run = null
        chat = null
        val workflowId = selectedId
        val result = withContext(Dispatchers.IO) {
            val loadedChat = request("chat?workflowId=" + workflowId.encode(), null)
            val loadedRuns = request("runs?workflowId=" + workflowId.encode(), null)
            loadedChat to loadedRuns
        }
        result.first.onSuccess {
            // 生成期间对话由轮询负责：这里迟到的首读没有计划，不能把已到的
            // 计划覆盖回去。
            if (!generating) {
                chat = it.studioChat()
                chatError = ""
            }
        }.onFailure { chatError = it.message ?: "读取对话失败" }
        result.second.onSuccess { json ->
            val loaded = json.optJSONArray("runs").studioObjects().map { it.studioRun() }
            // 带着目标进来时直接读那条运行，不要求它出现在列表里；目标只用一次，
            // 之后跟随最近一次运行。
            val target = pendingRunFocus.ifBlank { loaded.firstOrNull()?.id.orEmpty() }
            pendingRunFocus = ""
            target.takeIf(String::isNotBlank)?.let { runId ->
                withContext(Dispatchers.IO) { request("runs/detail?runId=" + runId.encode(), null) }
                    .onSuccess { run = it.studioRun() }
            }
        }
    }

    /**
     * 生成期间读当前对话。协调器一停下就结束，失败和超时也结束：
     * 按钮必须回到可用，否则页面会永久锁在「生成中」。与 Web 一致，
     * 连续两次读到非活动状态才算收敛，避免新一轮回合尚未开始就提前收尾。
     */
    LaunchedEffect(client, connected, active, foreground, selectedId, generating) {
        if (!generating || !active || !foreground || !connected || selectedId.isBlank()) return@LaunchedEffect
        try {
            val deadline = System.currentTimeMillis() + STUDIO_GENERATE_TIMEOUT_MS
            var idleTicks = 0
            while (true) {
                delay(STUDIO_CHAT_POLL_MS)
                val result = withContext(Dispatchers.IO) { request("chat?workflowId=" + selectedId.encode(), null) }
                var settled = false
                result.onSuccess { json ->
                    chat = json.studioChat()
                    chatError = ""
                    val status = chat?.status.orEmpty()
                    settled = when {
                        status in STUDIO_CHAT_FAILED -> true
                        !studioChatActive(status) -> ++idleTicks >= 2
                        else -> { idleTicks = 0; false }
                    }
                }.onFailure {
                    chatError = it.message ?: "读取生成结果失败"
                    settled = true
                }
                if (settled) break
                if (System.currentTimeMillis() > deadline) {
                    chatError = "协调器长时间没有结束，可以重试或刷新。"
                    break
                }
            }
            generating = false
        } finally {
            if (!generating) busy = false
        }
    }

    // 只轮询当前运行：终态停，切后台或离开页面也停，回来重新进这个 effect。
    LaunchedEffect(client, connected, active, foreground, run?.id, run?.status) {
        val runId = run?.id?.takeIf(String::isNotBlank) ?: return@LaunchedEffect
        if (!active || !foreground || !connected || !studioRunActive(run?.status.orEmpty())) return@LaunchedEffect
        var failures = 0
        var polling = true
        while (connected && polling && studioRunActive(run?.status.orEmpty())) {
            delay(STUDIO_RUN_POLL_MS)
            val result = withContext(Dispatchers.IO) { request("runs/detail?runId=" + runId.encode(), null) }
            result.onSuccess { failures = 0; run = it.studioRun() }
                .onFailure { if (++failures >= STUDIO_POLL_FAILURES) polling = false }
        }
    }

    // 新建信号：进入独立创作页。createDescription 不动——第一次是空白，
    // 从创作页退回列表再进来是接着未提交的草稿，都不预填任何历史工作流的提示词。
    var handledNew by remember { mutableIntStateOf(newRequest) }
    LaunchedEffect(newRequest) {
        if (newRequest != handledNew) {
            handledNew = newRequest
            selected = null
            selectedId = ""
            chat = null
            run = null
            description.value = ""
            error = ""
            busy = false
            generating = false
            chatRequestId = ""
            generateRequestId = ""
            creating = true
        }
    }

    // 标题栏刷新信号：只在列表层有意义，直接重读目录与列表。
    var handledRefresh by remember { mutableIntStateOf(refreshRequest) }
    LaunchedEffect(refreshRequest) {
        if (refreshRequest != handledRefresh) {
            handledRefresh = refreshRequest
            revision++
        }
    }

    // 标题栏返回信号：先关会话全页，再退创作页/详情页回列表；草稿不丢。
    var handledExit by remember { mutableIntStateOf(exitRequest) }
    LaunchedEffect(exitRequest) {
        if (exitRequest == handledExit) return@LaunchedEffect
        handledExit = exitRequest
        when {
            studioActorNode.isNotBlank() -> studioActorNode = ""
            creating -> creating = false
            selectedId.isNotBlank() -> backToList()
        }
    }

    // 当前层报给外层：外层据此切换标题（新建工作流）、返回目标与标题栏动作。
    val studioMode = when {
        studioActorNode.isNotBlank() -> "detail"
        creating -> "create"
        selectedId.isNotBlank() -> "detail"
        else -> "list"
    }
    LaunchedEffect(studioMode) { onModeChange(studioMode) }

    // 列表状态只读一次 orchestration 汇总（严禁逐条请求 runs）：服务端只返回
    // 活跃/失败/停止的运行并按更新时间倒序；同一工作流取最近一条，其余条目
    // 不在响应内就不标状态。形态对齐桌面端 normalizeOrchestration 的投影字段。
    LaunchedEffect(client, connected, active, revision, creating, selectedId) {
        if (!active || !connected || creating || selectedId.isNotBlank()) return@LaunchedEffect
        val payload = withContext(Dispatchers.IO) {
            request("orchestration?limit=40", null).getOrNull()
        } ?: return@LaunchedEffect
        val latest = linkedMapOf<String, String>()
        payload.optJSONArray("runs").studioObjects()
            .sortedByDescending { it.studioText("updatedAt") }
            .forEach { row ->
                val workflowId = row.studioText("workflowId")
                val status = row.studioText("status")
                if (workflowId.isNotBlank() && status.isNotBlank() && workflowId !in latest) {
                    latest[workflowId] = status
                }
            }
        listRunStatus = latest
    }

    val plan = chat?.plan
    val runActive = studioRunActive(run?.status.orEmpty())
    // LazyColumn 的 item 是普通 lambda，读可变状态无法智能转换；这里定住
    // 本帧的值，点击里再改状态也不会出现两套互相矛盾的画面。
    val current = selected
    val currentRun = run

    /** 创建工作流并让它生成第一版计划。回执后由对话轮询接管到协调器停下。 */
    fun createAndGenerate() {
        if (generating || busy) return
        val text = createDescription.value.trim()
        if (text.isBlank()) return
        busy = true
        error = ""
        if (generateRequestId.isBlank()) generateRequestId = studioRequestId("wf-gen")
        scope.launch {
            val created = withContext(Dispatchers.IO) {
                request("workflows/new", JSONObject()
                    .put("title", text.take(60))
                    .put("goal", text)
                    .apply { if (project.value.isNotBlank()) put("projectPath", project.value) }
                    .put("coordinatorModel", coordinatorModel.value)
                    .put("coordinatorEffort", coordinatorEffort.value)
                    .put("executorModel", executorModel.value)
                    .put("executorEffort", executorEffort.value)
                    .put("permission", permission.value))
            }
            val workflow = created.getOrNull()?.studioWorkflow()
            if (workflow == null) {
                busy = false
                error = created.exceptionOrNull()?.message ?: "创建工作流失败"
                return@launch
            }
            selected = workflow
            selectedId = workflow.id
            workflows = listOf(workflow) + workflows.filter { it.id != workflow.id }
            // 已提交：退出创作页并清空创作草稿，下次「新建」从空白开始；
            // 详情页输入框带上本轮任务文本，和以前从表单进详情时一致。
            creating = false
            createDescription.value = ""
            description.value = text
            // 新工作流还没有协调器会话，生成指令连同用户描述一起作为首条消息。
            val generated = withContext(Dispatchers.IO) {
                request("workflows/generate", JSONObject()
                    .put("workflowId", workflow.id)
                    .put("requestId", generateRequestId)
                    .put("text", text))
            }
            if (generated.isFailure) {
                busy = false
                error = generated.exceptionOrNull()?.message ?: "生成工作流失败"
                return@launch
            }
            generating = true
        }
    }

    /**
     * 对已有协调器会话再生成。服务端的 generate 在已有 thread 时忽略 text，
     * 所以先发一条普通消息把修改意图说清楚，再发生成指令。
     */
    /**
     * 对已有协调器会话再生成。已有 thread 时服务端会把本轮 text 与生成指令
     * 一起发出去，所以只发一次 generate；额外的 chat 会让用户看到两轮回复。
     */
    fun regenerate() {
        if (generating || busy || selectedId.isBlank()) return
        val text = description.value.trim()
        busy = true
        error = ""
        scope.launch {
            if (generateRequestId.isBlank()) generateRequestId = studioRequestId("wf-gen")
            val generated = withContext(Dispatchers.IO) {
                request("workflows/generate", JSONObject()
                    .put("workflowId", selectedId)
                    .put("requestId", generateRequestId)
                    .put("text", text))
            }
            if (generated.isFailure) {
                busy = false
                error = generated.exceptionOrNull()?.message ?: "生成工作流失败"
                return@launch
            }
            generating = true
        }
    }

    /** 确认计划：只 apply，不启动；启动是下面单独的动作。 */
    fun applyPlan() {
        val workflow = current ?: return
        val target = plan ?: return
        if (busy || generating) return
        busy = true
        error = ""
        scope.launch {
            val applied = withContext(Dispatchers.IO) {
                request("workflows/apply", JSONObject()
                    .put("workflowId", workflow.id)
                    .put("definition", studioDefinition(target)))
            }
            val updated = applied.getOrNull()?.studioWorkflow()
            busy = false
            if (updated == null) {
                error = applied.exceptionOrNull()?.message ?: "应用计划失败"
                return@launch
            }
            selected = updated
            workflows = workflows.map { if (it.id == updated.id) updated else it }
            // 计划已写进定义；预览收起，步骤区按已应用的定义显示，等待开始。
            chat = chat?.copy(plan = null)
            chatRequestId = ""
            generateRequestId = ""
        }
    }

    fun startRun() {
        val workflow = current ?: return
        if (busy || generating) return
        busy = true
        error = ""
        scope.launch {
            val started = withContext(Dispatchers.IO) {
                request("runs/start", JSONObject().put("workflowId", workflow.id).put("permission", permission.value))
            }
            busy = false
            started.onSuccess { run = it.studioRun() }
                .onFailure { error = it.message ?: "启动运行失败" }
        }
    }

    fun stopRun() {
        val target = currentRun ?: return
        if (busy) return
        busy = true
        scope.launch {
            val stopped = withContext(Dispatchers.IO) { request("runs/stop", JSONObject().put("runId", target.id)) }
            busy = false
            stopped.onSuccess { run = it.studioRun() }
                .onFailure { error = it.message ?: "停止运行失败" }
        }
    }

    /**
     * 审批回执是审批接口自己的响应，不是运行或工作流视图：提交后必须重读
     * runs/detail 或 chat 才能看到真实状态与下一步。
     */
    fun resolveApproval(scopeName: String, approval: StudioApproval, decision: String, answers: JSONObject?) {
        val workflow = current ?: return
        if (busy) return
        busy = true
        scope.launch {
            val body = JSONObject().put("approvalId", approval.id).apply {
                if (scopeName == "run") put("runId", currentRun?.id.orEmpty()) else put("workflowId", workflow.id)
                if (answers != null) put("answers", answers) else put("decision", decision)
            }
            val action = if (scopeName == "run") "runs/approve" else "workflows/approve"
            val submitted = withContext(Dispatchers.IO) { request(action, body) }
            if (submitted.isFailure) {
                busy = false
                error = submitted.exceptionOrNull()?.message ?: "提交审批失败"
                return@launch
            }
            val refreshed = withContext(Dispatchers.IO) {
                if (scopeName == "run") request("runs/detail?runId=" + currentRun?.id.orEmpty().encode(), null)
                else request("chat?workflowId=" + workflow.id.encode(), null)
            }
            busy = false
            refreshed.onSuccess { json ->
                if (scopeName == "run") run = json.studioRun() else chat = json.studioChat()
            }.onFailure { error = it.message ?: "读取审批结果失败" }
        }
    }

    // 发送协调器消息：普通对话，不触发生成。
    fun sendChat() {
        val workflow = current ?: return
        val text = description.value.trim()
        if (busy || generating || text.isBlank()) return
        busy = true
        error = ""
        if (chatRequestId.isBlank()) chatRequestId = studioRequestId("wf-chat")
        scope.launch {
            val sent = withContext(Dispatchers.IO) {
                request("workflows/chat", JSONObject()
                    .put("workflowId", workflow.id)
                    .put("requestId", chatRequestId)
                    .put("text", text))
            }
            if (sent.isFailure) {
                busy = false
                error = sent.exceptionOrNull()?.message ?: "发送消息失败"
                return@launch
            }
            chatRequestId = ""
            description.value = ""
            generating = true
        }
    }

    if (loading && workflows.isEmpty() && current == null && !creating) {
        WorkflowLoading()
        return
    }
    if (loadError.isNotBlank() && current == null && !creating) {
        NativeSettingsBody { WorkflowNotice(loadError, retry = { revision++ }) }
        return
    }

    // 头部消息入口与轨迹里的交接面板共用一个打开信号：点头部就展开第一条有
    // 消息的步骤，打开的是同一个交接面板，不复制第二份正文渲染。状态放在
    // LazyColumn 外，item 里只能渲染，不能声明 remember。
    var messageOpenTick by remember(run?.id) { mutableIntStateOf(0) }
    // 三层共用一个 LazyColumn 时按层分开状态：从列表打开详情、再返回列表要回到打开前的位置，
    // 从参与者会话返回轨迹同理；详情状态按工作流分开，不同工作流不互相继承滚动位置。
    val studioListState = rememberLazyListState()
    val studioCreateState = rememberLazyListState()
    val studioDetailState = key(selectedId) { rememberLazyListState() }

    // 参与者会话独立全页：替换工作流页内容（页面标题栏保留），返回恢复原运行与轨迹展开。
    // 快照只读：数据走 actor-session 三元组校验；已结束时点击“转到聊天”核验转入后
    // 可在原生完整会话手动发消息，运行中只看快照并提示结束后可转入。
    val actorRun = run
    val studioActorRow = actorRun?.nodes?.firstOrNull { it.nodeId == studioActorNode }
    if (studioActorRow != null && actorRun != null) {
        Column(Modifier.fillMaxWidth().weight(1f).testTag("studioActorPage")) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TextButton(
                    onClick = { studioActorNode = "" },
                    modifier = Modifier.testTag("studioActorBack"),
                ) { Text("返回") }
                Text(
                    studioActorRow.title.ifBlank { "会话" },
                    Modifier.weight(1f), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = NativeInk,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                val actorModel = studioModelLabel(studioActorRow.model)
                if (actorModel.isNotBlank()) Text(actorModel, fontSize = 11.sp, color = NativeMuted, maxLines = 1)
            }
            key(studioActorRow.nodeId) {
                Column(
                    Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                        .padding(nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 28.dp))),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    WorkflowActorSessionContent(
                        vm, actorRun.workflowId, actorRun.id, studioActorRow.nodeId,
                        expectedThreadId = studioActorRow.threadId,
                        runStatus = actorRun.status,
                        title = studioActorRow.title,
                        projectPath = current?.projectPath.orEmpty(),
                        model = studioActorRow.model,
                        effort = studioActorRow.effort,
                        onOpenThread = onOpenThread,
                    )
                }
            }
        }
        return
    }

    LazyColumn(
        Modifier.weight(1f).fillMaxWidth().testTag("workflowStudio"),
        state = when { creating -> studioCreateState; selectedId.isNotBlank() -> studioDetailState; else -> studioListState },
        contentPadding = nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp)),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (error.isNotBlank()) item { WorkflowNotice(error, isError = true) }

        if (creating) {
            // 独立创作页：只有点标题栏「新建」才进来；退回列表保留未提交草稿。
            item {
                StudioSettingsForm(
                    project = project.value, onProject = { project.value = it },
                    coordinatorModel = coordinatorModel.value, onCoordinator = { coordinatorModel.value = it },
                    coordinatorEffort = coordinatorEffort.value, onCoordinatorEffort = { coordinatorEffort.value = it },
                    executorModel = executorModel.value, onExecutor = { executorModel.value = it },
                    executorEffort = executorEffort.value, onExecutorEffort = { executorEffort.value = it },
                    permission = permission.value, onPermission = { permission.value = it },
                    catalog = catalog, enabled = connected && !busy && !generating,
                )
            }
            item {
                StudioTaskCard(
                    description = createDescription.value, onDescription = { createDescription.value = it },
                    enabled = connected && !busy && !generating,
                    generating = generating,
                    actionLabel = "生成工作流",
                    actionTag = "workflowGenerate",
                    onAction = ::createAndGenerate,
                    actionEnabled = connected && !busy && !generating && createDescription.value.isNotBlank() &&
                        coordinatorModel.value.isNotBlank() && executorModel.value.isNotBlank(),
                    hint = when {
                        catalog.models.isEmpty() -> "当前没有可编排的模型。"
                        else -> ""
                    },
                )
            }
            item {
                TextButton(
                    onClick = { creating = false },
                    modifier = Modifier.testTag("workflowCreateBack"),
                ) { Text("返回工作流列表") }
            }
        } else if (current == null) {
            // 列表层只有已有工作流，表单绝不常驻；没有时给空态引导去新建。
            if (workflows.isNotEmpty()) {
                // 懒加载逐行渲染：一行一个 item，轻分隔线，不把整列塞进单个 item。
                itemsIndexed(workflows, key = { _, workflow -> "workflow:${workflow.id}" }) { index, workflow ->
                    Column {
                        if (index > 0) Divider(
                            Modifier.padding(start = 14.dp),
                            color = MaterialTheme.colors.onSurface.copy(alpha = .065f),
                            thickness = .5.dp,
                        )
                        StudioWorkflowRow(workflow, listRunStatus[workflow.id].orEmpty()) open@{
                            if (onOpenWorkflow != null) {
                                onOpenWorkflow(workflow.id)
                                return@open
                            }
                            // 进入另一条工作流要把上一页的锁和请求 ID 一起放下；
                            // 否则在途状态会以新页面的名义继续锁住按钮。
                            busy = false
                            generating = false
                            error = ""
                            chatError = ""
                            chatRequestId = ""
                            generateRequestId = ""
                            selected = workflow
                            selectedId = workflow.id
                            description.value = workflow.goal
                        }
                    }
                }
            } else if (!loading) {
                item {
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 28.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text("还没有工作流", fontSize = 15.sp, fontWeight = FontWeight.Medium, color = NativeInk)
                        Text(
                            "点右上角「新建」，写下要完成的事，就能生成第一条工作流。",
                            fontSize = 13.sp, lineHeight = 19.sp, color = NativeMuted, textAlign = TextAlign.Center,
                        )
                        TextButton(
                            onClick = onRequestCreate, enabled = connected,
                            modifier = Modifier.testTag("workflowEmptyNew"),
                        ) { Text("新建工作流") }
                    }
                }
            }
        } else {
            item {
                StudioWorkflowHeader(workflow = current, run = currentRun, onBack = { backToList() })
            }

            if (plan != null) {
                item { SettingsSectionLabel("计划预览 · 尚未运行") }
                item {
                    NativeSettingsGroup {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            if (plan.title.isNotBlank()) Text(plan.title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            if (plan.goal.isNotBlank()) Text(plan.goal, fontSize = 13.sp, lineHeight = 19.sp, color = NativeMuted)
                            Text("${plan.steps.size} 步 · 确认后写入工作流，再单独开始执行", fontSize = 11.sp, color = NativeMuted)
                        }
                    }
                }
                // 主操作紧跟摘要：确认前先能修改，不必滚过整份步骤再找按钮。
                item {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            onClick = { chat = chat?.copy(plan = null) },
                            enabled = !busy && !generating,
                        ) { Text("返回修改") }
                        Button(
                            onClick = ::applyPlan,
                            enabled = connected && !busy && !generating,
                            modifier = Modifier.weight(1f).testTag("workflowApply"),
                        ) { Text(if (busy) "应用中…" else "应用计划") }
                    }
                }
                items(plan.steps, key = { "plan:${it.id}" }) { step ->
                    StudioPlanRow(step, current.executorModel)
                }
            }

            if (plan == null && current.steps.isEmpty() && currentRun == null) {
                item {
                    StudioTaskCard(
                        description = description.value, onDescription = { description.value = it },
                        enabled = connected && !busy && !generating, generating = generating,
                        actionLabel = "重新生成", actionTag = "workflowGenerate",
                        onAction = ::regenerate,
                        actionEnabled = connected && !busy && !generating,
                        hint = if (generating) "协调器正在生成步骤…" else "补充或修改描述后重新生成，确认前不会运行。",
                    )
                }
            }

            // 已应用的定义：可以直接开始执行。
            if (plan == null && current.steps.isNotEmpty()) {
                val canStart = connected && !busy && !generating && !runActive
                item {
                    Button(
                        onClick = ::startRun, enabled = canStart,
                        modifier = Modifier.fillMaxWidth().testTag("workflowStart"),
                    ) { Text(if (busy && runActive.not()) "启动中…" else "开始执行") }
                }
                item { SettingsSectionLabel("执行步骤") }
                items(current.steps, key = { "step:${it.id}" }) { step ->
                    StudioPlanRow(step, current.executorModel)
                }
            }

            // 运行段紧跟步骤区：启动后马上要看到进度、审批与停止。
            if (currentRun != null) {
                item { SettingsSectionLabel("运行") }
                item {
                    StudioRunHeader(
                        currentRun, runActive, busy,
                        onStop = ::stopRun,
                        onOpenMessages = { messageOpenTick++ },
                    )
                }
                items(currentRun.approvals, key = { "run-approval:${it.id}" }) { approval ->
                    StudioApprovalCard(approval, enabled = connected && !busy) { decision, answers ->
                        resolveApproval("run", approval, decision, answers)
                    }
                }
                // 执行轨迹：一条纵向轨道承载全部步骤，顺序就是服务端 nodes 的顺序；
                // 没有依赖字段就不画额外连线，顺序线也不代表消息。
                item { StudioRunTrack(vm, currentRun, messagesOpenTick = messageOpenTick, onOpenSession = { studioActorNode = it }) }
                if (currentRun.error.isNotBlank()) item { WorkflowNotice(currentRun.error, isError = true) }
            }

            // 协调器对话与审批：生成期间也会出现在这里，排在执行之后。
            val messages = chat?.messages.orEmpty()
            if (messages.isNotEmpty() || chatError.isNotBlank() || chat?.approvals?.isNotEmpty() == true) {
                item { SettingsSectionLabel("协调器") }
                if (chatError.isNotBlank()) item { WorkflowNotice(chatError, isError = true) }
                items(messages.takeLast(8), key = { index -> "msg:$index" }) { (role, text) ->
                    StudioMessageRow(vm, role, text)
                }
                items(chat?.approvals.orEmpty(), key = { "chat-approval:${it.id}" }) { approval ->
                    StudioApprovalCard(approval, enabled = connected && !busy) { decision, answers ->
                        resolveApproval("chat", approval, decision, answers)
                    }
                }
            }

            if (selectedId.isNotBlank()) {
                item {
                    StudioTaskCard(
                        description = description.value, onDescription = { description.value = it },
                        enabled = connected && !busy && !generating, generating = generating,
                        actionLabel = if (plan != null) "按补充意见重生成" else "发给协调器",
                        actionTag = "workflowChat",
                        onAction = { if (plan != null) regenerate() else sendChat() },
                        actionEnabled = connected && !busy && !generating && description.value.isNotBlank(),
                        hint = "补充要求会发给协调器；要采用新计划，重新生成并再次确认。",
                    )
                }
            }
        }

        if (!creating) item {
            TextButton(onClick = openNativeRuns, enabled = connected) { Text("查看 ZCode 原生运行记录") }
        }
    }
}

private const val STUDIO_ROUTE = "/api/console-management/workflow-studio/"
private const val STUDIO_CHAT_POLL_MS = 1800L
private const val STUDIO_RUN_POLL_MS = 2000L
private const val STUDIO_POLL_FAILURES = 4
private const val STUDIO_GENERATE_TIMEOUT_MS = 180_000L

/** 协调器已经失败：不必等第二次读，直接收尾并保留错误。 */
private val STUDIO_CHAT_FAILED = setOf("error", "failed", "interrupted", "command_unknown")

private fun String.encode(): String = java.net.URLEncoder.encode(this, "UTF-8")

/** 协调器还在推进时返回 true；idle/完成/错误都算停下。 */
internal fun studioChatActive(status: String?): Boolean = when (status) {
    null, "", "idle", "completed", "error", "failed", "interrupted", "command_unknown" -> false
    else -> true
}

/**
 * apply 要的是 definition 对象（version/title/goal/steps），而 chat 的 plan
 * 已经拍平在同一层；模型和档位原样带上，不做本地推断。
 */
internal fun studioDefinition(plan: StudioWorkflow): JSONObject = JSONObject()
    .put("version", 1)
    .put("title", plan.title)
    .put("goal", plan.goal)
    .put("steps", JSONArray().apply {
        plan.steps.forEach { step ->
            put(JSONObject()
                .put("id", step.id)
                .put("title", step.title)
                .put("instruction", step.instruction)
                .put("acceptance", step.acceptance)
                .put("model", step.model)
                .put("effort", step.effort)
                .put("parallelGroup", step.parallelGroup))
        }
    })

@Composable
private fun StudioTaskCard(
    description: String,
    onDescription: (String) -> Unit,
    enabled: Boolean,
    generating: Boolean,
    actionLabel: String,
    actionTag: String,
    onAction: () -> Unit,
    actionEnabled: Boolean,
    hint: String,
) {
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedTextField(
                description, onDescription,
                label = { Text("任务描述") },
                placeholder = { Text("要完成什么、验收标准") },
                enabled = enabled,
                modifier = Modifier.fillMaxWidth().heightIn(min = 96.dp).testTag("workflowTask"),
            )
            Button(
                onClick = onAction, enabled = actionEnabled,
                modifier = Modifier.fillMaxWidth().testTag(actionTag),
            ) { Text(if (generating) "生成中…" else actionLabel) }
            if (hint.isNotBlank()) Text(hint, fontSize = 11.sp, lineHeight = 16.sp, color = NativeMuted)
        }
    }
}

@Composable
private fun StudioWorkflowHeader(workflow: StudioWorkflow, run: StudioRun?, onBack: () -> Unit) {
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    workflow.title, Modifier.weight(1f), fontSize = 17.sp, fontWeight = FontWeight.SemiBold,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                TextButton(onClick = onBack) { Text("工作流列表") }
            }
            val projectLabel = workflow.projectPath.substringAfterLast('/').ifBlank { workflow.projectPath }
            if (projectLabel.isNotBlank()) Text(
                projectLabel,
                fontSize = 11.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            val meta = buildList {
                if (workflow.steps.isNotEmpty()) add("${workflow.steps.size} 步")
                if (workflow.permission == "full") add("完全访问")
                if (run != null) add(studioRunLabel(run.status))
            }
            if (meta.isNotEmpty()) Text(meta.joinToString(" · "), fontSize = 11.sp, color = NativeMuted)
        }
    }
}

/**
 * 列表行只给扫读必需的事实：名称、项目短名、步数；最近运行状态可用时才显示
 * 真实状态（runStatus 来自 orchestration 汇总，没有对应记录时为空）。模型 ID 不进列表。
 */
@Composable
private fun StudioWorkflowRow(workflow: StudioWorkflow, runStatus: String, open: () -> Unit) {
    val knownStatus = runStatus.takeIf { it.isNotBlank() && it != "ready" }
    Row(
        Modifier.fillMaxWidth().nativeSettingsRowClick(onClick = open).testTag("studioWorkflowRow")
            .heightIn(min = 60.dp).padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(workflow.title, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                color = NativeInk, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val projectLabel = workflow.projectPath.substringAfterLast('/').ifBlank { workflow.projectPath }
            val stepLabel = if (workflow.steps.isNotEmpty()) "${workflow.steps.size} 步" else "未生成"
            Text(
                listOf(projectLabel, stepLabel).filter(String::isNotBlank).joinToString(" · "),
                fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        if (knownStatus != null) Text(
            studioRunLabel(knownStatus), fontSize = 11.sp, lineHeight = 15.sp,
            color = studioStatusColor(knownStatus), maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        ModernIcon(R.drawable.ic_lucide_chevron_right, modifier = Modifier.size(14.dp), tint = NativeMuted)
    }
}

@Composable
private fun StudioMessageRow(vm: NativeViewModel, role: String, text: String) {
    val user = role == "user"
    Box(Modifier.fillMaxWidth(), contentAlignment = if (user) Alignment.CenterEnd else Alignment.CenterStart) {
        Column(
            Modifier.fillMaxWidth(0.92f).clip(Radius.Card)
                .background(if (user) NativeAccent.copy(alpha = 0.08f) else NativeWash)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(if (user) "你" else "协调器", fontSize = 11.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
            NativeRichText(vm, text)
        }
    }
}

@Composable
private fun StudioPlanRow(step: StudioStep, fallbackModel: String) {
    NativeSettingsGroup {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 11.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(Modifier.size(22.dp).clip(CircleShape).background(NativeWash), contentAlignment = Alignment.Center) {
                Text(step.id.substringAfterLast('-').take(2).ifBlank { "·" }, fontSize = 10.sp, color = NativeMuted)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(step.title.ifBlank { "未命名步骤" }, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                if (step.instruction.isNotBlank()) Text(
                    step.instruction, fontSize = 12.sp, lineHeight = 18.sp, color = NativeMuted,
                    maxLines = 4, overflow = TextOverflow.Ellipsis,
                )
                val model = step.model.ifBlank { fallbackModel }
                if (model.isNotBlank()) Text(
                    studioModelLabel(model) + if (step.effort.isNotBlank()) " · " + step.effort else "",
                    fontSize = 11.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun StudioRunHeader(
    run: StudioRun,
    active: Boolean,
    busy: Boolean,
    onStop: () -> Unit,
    onOpenMessages: () -> Unit,
) {
    val activeNode = run.nodes.firstOrNull { it.nodeId == run.activeNodeId }
        ?: run.nodes.firstOrNull { studioNodeActive(it.status) }
    val failed = run.nodes.count { it.status == "failed" }
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(studioRunLabel(run.status), Modifier.weight(1f), fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                if (run.total > 0) Text(
                    "${run.done}/${run.total} 步" + if (failed > 0) " · $failed 步失败" else "",
                    fontSize = 12.sp, color = NativeMuted,
                )
            }
            if (run.total > 0) LinearProgressIndicator(
                progress = (run.done.toFloat() / run.total).coerceIn(0f, 1f),
                modifier = Modifier.fillMaxWidth().clip(Radius.Button),
                color = studioStatusColor(run.status), backgroundColor = NativeWash,
            )
            // 谁在做什么：当前步骤连同它自己的 Harness 与模型，紧跟进度。
            if (activeNode != null && active) Text(
                (if (activeNode.status == "waiting_approval") "等待确认：" else "正在执行：") +
                    activeNode.title.ifBlank { activeNode.nodeId } +
                    studioNodeModelSuffix(activeNode),
                fontSize = 11.sp, lineHeight = 16.sp, color = NativeMuted,
            )
            // 真实消息入口：只在后端确实记录了交接时出现，点开落到第一条消息。
            val messageCount = run.handoffs.sumOf { it.messages.size }
            if (messageCount > 0) TextButton(
                onClick = onOpenMessages,
                contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp),
                modifier = Modifier.heightIn(min = 28.dp).testTag("studioRunMessages"),
            ) { Text("$messageCount 条步骤消息", fontSize = 11.sp) }
            if (active) OutlinedButton(onClick = onStop, enabled = !busy) {
                Text(if (busy) "停止中…" else "停止运行")
            } else run.nodes.firstOrNull { it.status == "failed" }?.let {
                Text("失败步骤：" + it.title, fontSize = 11.sp, color = MaterialTheme.colors.error)
            }
        }
    }
}

/** 步骤自己的 Harness 与模型，带思考强度；没有模型时不补默认值。 */
private fun studioNodeModelSuffix(node: StudioNode): String {
    val parts = buildList {
        if (node.model.isNotBlank()) add(studioModelLabel(node.model))
        if (node.effort.isNotBlank()) add(node.effort)
    }
    return if (parts.isEmpty()) "" else " · " + parts.joinToString(" · ")
}

/** 轨迹里一次展开只属于当前步骤；切换运行由 rememberSaveable(run.id) 重建。 */
private const val STUDIO_HANDOFF_ALL = "*"

/**
 * 一次运行的执行轨迹。节点顺序就是服务端给出的执行顺序；平台不提供依赖字段，
 * 所以纵向轨道只表示引擎顺序，不画推断的 DAG，也不把顺序线当成消息。真实交接
 * 只出现在确实收发过消息的步骤上，点开才读正文。
 */
/**
 * 一次运行的执行轨迹。节点顺序就是服务端给出的执行顺序；平台不提供依赖字段，
 * 所以纵向轨道只表示引擎顺序，不画推断的 DAG，也不把顺序线当成消息。真实交接
 * 只出现在确实收发过消息的步骤上，点开才读正文。
 *
 * 一个步骤有两个互斥的交互：点节点行看步骤内容，点小消息图标只看交接。同一
 * 时刻只有一个展开区域，所以同一条正文不会既出现在步骤输出里又出现在交接面板里。
 * 两种展开都按 run.id + 节点 ID 记住，同一条运行的轮询刷新不会收起用户打开的
 * 内容；换节点或关闭交接会清掉交接筛选。
 */
@Composable
private fun StudioRunTrack(vm: NativeViewModel, run: StudioRun, messagesOpenTick: Int = 0, onOpenSession: (String) -> Unit) {
    val activeNode = run.nodes.firstOrNull { it.nodeId == run.activeNodeId }
    // 空 = 全部收起。detail 与 handoff 是同一位置的两个互斥状态。
    var openNodeId by rememberSaveable(run.id) { mutableStateOf("") }
    var openMode by rememberSaveable(run.id) { mutableStateOf("") }
    var handoffFilter by rememberSaveable(run.id) { mutableStateOf("") }
    val handoffsFor = { nodeId: String -> run.handoffs.filter { it.from == nodeId || it.to == nodeId } }

    fun closeNode() {
        openNodeId = ""
        openMode = ""
        handoffFilter = ""
    }

    // 头部消息入口：落到第一条确实收发过消息的步骤，用同一次交接展开。
    LaunchedEffect(messagesOpenTick) {
        if (messagesOpenTick <= 0) return@LaunchedEffect
        val first = run.nodes.firstOrNull { handoffsFor(it.nodeId).isNotEmpty() } ?: return@LaunchedEffect
        openNodeId = first.nodeId
        openMode = STUDIO_TRACK_HANDOFF
        handoffFilter = STUDIO_HANDOFF_ALL
    }

    NativeSettingsGroup {
        Column(Modifier.fillMaxWidth().testTag("studioRunTrack").padding(vertical = 4.dp)) {
            run.nodes.forEachIndexed { index, node ->
                val active = node.nodeId == run.activeNodeId
                val open = node.nodeId == openNodeId
                val showDetail = open && openMode == STUDIO_TRACK_DETAIL
                val showHandoff = open && openMode == STUDIO_TRACK_HANDOFF
                val nodeHandoffs = handoffsFor(node.nodeId)
                Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                    StudioTrackRail(
                        last = index == run.nodes.lastIndex,
                        color = studioStatusColor(node.status),
                        active = active,
                    )
                    Column(
                        Modifier.weight(1f)
                            .padding(top = 2.dp, bottom = if (index == run.nodes.lastIndex) 2.dp else 6.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth().clip(Radius.Field)
                                .nativeSettingsRowClick {
                                    // 点步骤行只切换步骤内容；再点一次就收起。
                                    if (showDetail) closeNode()
                                    else {
                                        openNodeId = node.nodeId
                                        openMode = STUDIO_TRACK_DETAIL
                                        handoffFilter = ""
                                    }
                                }
                                .padding(vertical = 6.dp, horizontal = 4.dp)
                                .testTag("studioTrackNode:" + node.nodeId),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Text(
                                    (if (node.ordinal > 0) "${node.ordinal}. " else "") + node.title.ifBlank { "步骤" },
                                    fontSize = 13.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                                )
                                val meta = studioNodeModelSuffix(node)
                                if (meta.isNotBlank()) Text(
                                    meta.removePrefix(" · "), fontSize = 11.sp, color = NativeMuted,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                                )
                            }
                            // 真实交接：只有存在消息才出现的小图标，只开交接，不动步骤内容。
                            if (nodeHandoffs.isNotEmpty()) {
                                StudioHandoffEntry(
                                    nodeId = node.nodeId,
                                    handoffs = nodeHandoffs,
                                    expanded = showHandoff,
                                    onToggle = {
                                        if (showHandoff) closeNode()
                                        else {
                                            openNodeId = node.nodeId
                                            openMode = STUDIO_TRACK_HANDOFF
                                            handoffFilter = STUDIO_HANDOFF_ALL
                                        }
                                    },
                                )
                            }
                            Text(studioRunLabel(node.status), fontSize = 11.sp, color = studioStatusColor(node.status))
                        }
                        if (showHandoff) {
                            StudioHandoffPanel(vm, nodeHandoffs, handoffFilter) { handoffFilter = it }
                        }
                        if (showDetail) StudioTrackDetail(vm, node, run.workflowId, run.id, onOpenSession)
                    }
                }
            }
            if (run.nodes.isEmpty()) Text(
                "还没有执行步骤。", Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                fontSize = 12.sp, color = NativeMuted,
            )
            // 头部已经写进度；这里只补充“当前正在哪一步”，不重复状态徽标。
            if (activeNode != null) Text(
                "当前步骤：" + activeNode.title.ifBlank { activeNode.nodeId },
                Modifier.padding(start = 14.dp, bottom = 6.dp), fontSize = 11.sp, color = NativeMuted,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private const val STUDIO_TRACK_DETAIL = "detail"
private const val STUDIO_TRACK_HANDOFF = "handoff"

@Composable
private fun StudioTrackRail(last: Boolean, color: Color, active: Boolean) {
    Column(
        Modifier.width(22.dp).fillMaxHeight(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.padding(top = 7.dp).size(if (active) 9.dp else 7.dp)
                .clip(CircleShape).background(if (active) color else color.copy(alpha = 0.55f))
                .testTag("studioTrackDot"),
        )
        if (!last) Box(
            Modifier.padding(top = 2.dp).width(1.dp).weight(1f)
                .background(color.copy(alpha = 0.25f)),
        )
    }
}

/** 展开内容：验收、错误、结果；完整安全 Markdown 渲染，不截断。 */
@Composable
private fun StudioTrackDetail(vm: NativeViewModel, node: StudioNode, workflowId: String = "", runId: String = "", onOpenSession: (String) -> Unit) {
    Column(
        Modifier.padding(start = 4.dp, end = 8.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (node.activity.isNotBlank() && studioNodeActive(node.status)) Text(
            "正在：" + node.activity, fontSize = 11.sp, lineHeight = 16.sp, color = NativeMuted,
        )
        // 会话是独立全页快照：按运行三元组经本机控制台 actor-session 读取（服务端已校验
        // workflowId/runId/nodeId 归属），隐藏步骤不进普通 sidebar；快照页已结束时点
        // “转到聊天”核验转入才进原生页，发送只发生在原生页由用户手动触发，运行中不接管。
        if (node.threadId.isNotBlank()) TextButton(
            onClick = { onOpenSession(node.nodeId) },
            contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp),
            modifier = Modifier.testTag("studioNodeOpenSession:" + node.nodeId),
        ) { Text("打开会话", fontSize = 12.sp) }
        if (node.acceptance.isNotBlank()) Text(
            "验收：" + node.acceptance, fontSize = 11.sp, lineHeight = 16.sp, color = NativeMuted,
        )
        if (node.error.isNotBlank()) Text(
            node.error, fontSize = 11.sp, lineHeight = 16.sp, color = MaterialTheme.colors.error,
        )
        if (node.output.isNotBlank()) {
            NativeRichText(vm, node.output)
        } else if (node.error.isBlank() && !studioNodeActive(node.status)) {
            Text("暂无结果", fontSize = 11.sp, color = NativeMuted)
        }
    }
}

/**
 * 紧凑入口：只显示条数。用 IconButton 拿到标准触摸目标与按钮语义，视觉上仍是
 * 一枚小 chip；标签里带上相邻步骤标题和条数，读屏能分清是哪一步的交接。
 */
@Composable
private fun StudioHandoffEntry(
    nodeId: String,
    handoffs: List<StudioHandoffGroup>,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    val count = handoffs.sumOf { it.messages.size }
    val titles = handoffs.map { if (it.from == nodeId) it.fromTitle else it.toTitle }.distinct()
    val label = (if (expanded) "收起交接：" else "查看交接：") +
        titles.joinToString("、") + "，" + count + " 条"
    IconButton(
        onClick = onToggle,
        modifier = Modifier.size(36.dp)
            .semantics { contentDescription = label }
            .testTag("studioHandoffEntry:" + nodeId),
    ) {
        Row(
            Modifier.clip(Radius.Chip).background(NativeWash)
                .padding(horizontal = 5.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            ModernIcon(R.drawable.ic_lucide_share_2, null, Modifier.size(11.dp), NativeMuted)
            Text("$count", fontSize = 10.sp, color = NativeMuted, maxLines = 1)
        }
    }
}

/**
 * 按接收步骤筛选的真实交接。正文默认折叠；展开某条才显示完整文本，
 * 时间用服务端给的 createdAt 原样格式化，不推算。
 */
@Composable
private fun StudioHandoffPanel(
    vm: NativeViewModel,
    handoffs: List<StudioHandoffGroup>,
    selectedStep: String,
    onSelectStep: (String) -> Unit,
) {
    val steps = handoffs.map { it.to }.distinct()
    val all = selectedStep == STUDIO_HANDOFF_ALL || selectedStep !in steps
    val visible = if (all) handoffs else handoffs.filter { it.to == selectedStep }
    Column(
        Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, bottom = 8.dp)
            .testTag("studioHandoffPanel"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // 筛选项可能很长：横向滚动，保证每个都能触达，不会被 Row 挤掉。
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            StudioHandoffFilter(all, "全部", STUDIO_HANDOFF_ALL) { onSelectStep(STUDIO_HANDOFF_ALL) }
            steps.forEach { step ->
                StudioHandoffFilter(
                    !all && step == selectedStep,
                    handoffs.first { it.to == step }.toTitle,
                    step,
                ) { onSelectStep(step) }
            }
        }
        visible.forEach { group ->
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                // 同一对步骤可能有多条：逐条保留，不合并成一条摘要。
                group.messages.forEach { message ->
                    StudioHandoffMessage(vm, group, message)
                }
            }
        }
    }
}

@Composable
private fun StudioHandoffFilter(selected: Boolean, label: String, value: String, select: () -> Unit) {
    Text(
        label, Modifier.clip(Radius.Chip)
            .background(if (selected) NativeAccent.copy(alpha = .12f) else NativeWash)
            .nativeSettingsRowClick(onClick = select)
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .testTag("studioHandoffFilter:" + value),
        fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
        color = if (selected) NativeAccent else NativeMuted,
    )
}

@Composable
private fun StudioHandoffMessage(vm: NativeViewModel, group: StudioHandoffGroup, message: StudioHandoff) {
    Column(
        Modifier.fillMaxWidth().clip(Radius.Card).background(NativeWash)
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .testTag("studioHandoffMessage:" + message.id),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().testTag("studioHandoffRoute:" + message.id),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                group.fromTitle, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = NativeInk,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            ModernIcon(R.drawable.ic_lucide_arrow_right, modifier = Modifier.size(11.dp), tint = NativeMuted)
            Text(
                group.toTitle, fontSize = 11.sp, color = NativeMuted, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            val at = studioHandoffTime(message.createdAt)
            if (at.isNotBlank()) Text(at, fontSize = 11.sp, color = NativeMuted)
        }
        NativeRichText(vm, message.text)
    }
}

@Composable
private fun StudioApprovalCard(approval: StudioApproval, enabled: Boolean, submit: (String, JSONObject?) -> Unit) {
    var answers by rememberSaveable(approval.id) { mutableStateOf<Map<String, String>>(emptyMap()) }
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(approval.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            if (approval.detail.isNotBlank()) Text(approval.detail, fontSize = 12.sp, lineHeight = 18.sp, color = NativeMuted)
            if (approval.questions.isEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { submit("accept", null) }, enabled = enabled) { Text("允许") }
                    OutlinedButton(onClick = { submit("decline", null) }, enabled = enabled) { Text("拒绝") }
                }
            } else {
                approval.questions.forEach { (id, question) ->
                    Text(question, fontSize = 13.sp)
                    OutlinedTextField(
                        answers[id].orEmpty(), { answers = answers + (id to it) },
                        label = { Text("回答") }, enabled = enabled,
                        modifier = Modifier.fillMaxWidth().testTag("approvalAnswer:$id"),
                    )
                }
                Button(
                    onClick = {
                        val payload = JSONObject()
                        approval.questions.forEach { (id, _) ->
                            payload.put(id, JSONObject().put("answers", JSONArray(listOf(answers[id].orEmpty()))))
                        }
                        submit("", payload)
                    },
                    enabled = enabled && approval.questions.all { answers[it.first].orEmpty().isNotBlank() },
                ) { Text("提交回答") }
            }
        }
    }
}

@Composable
private fun StudioSettingsForm(
    project: String, onProject: (String) -> Unit,
    coordinatorModel: String, onCoordinator: (String) -> Unit,
    coordinatorEffort: String, onCoordinatorEffort: (String) -> Unit,
    executorModel: String, onExecutor: (String) -> Unit,
    executorEffort: String, onExecutorEffort: (String) -> Unit,
    permission: String, onPermission: (String) -> Unit,
    catalog: StudioCatalog, enabled: Boolean,
) {
    val coordinator = catalog.models.firstOrNull { it.id == coordinatorModel }
    val executor = catalog.models.firstOrNull { it.id == executorModel }
    // 六个选择器铺开会把任务描述和主按钮挤出首屏；默认只显示一行摘要，
    // 需要改设置时再展开。
    var expanded by rememberSaveable { mutableStateOf(false) }
    val summary = listOfNotNull(
        catalog.projects.firstOrNull { it.path == project }?.name ?: project.substringAfterLast('/').ifBlank { "不指定项目" },
        coordinator?.display ?: coordinatorModel.ifBlank { "未选模型" },
        executor?.display ?: executorModel.ifBlank { "未选执行" },
    ).joinToString(" · ") + if (permission == "full") " · 完全访问" else ""
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(summary, Modifier.weight(1f), fontSize = 12.sp, color = NativeMuted,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                TextButton(onClick = { expanded = !expanded }, enabled = enabled) {
                    Text(if (expanded) "收起" else "设置")
                }
            }
            if (!expanded) return@Column
            StudioPicker(
                "项目", catalog.projects.firstOrNull { it.path == project }?.name ?: project.ifBlank { "不指定项目" },
                listOf(Triple("", "不指定项目", true)) + catalog.projects.map { Triple(it.path, it.name + " · " + it.path.substringAfterLast('/'), true) },
                enabled, onProject,
            )
            StudioPicker(
                "协调模型", coordinator?.display ?: coordinatorModel.ifBlank { "请选择" },
                catalog.models.map { Triple(it.id, studioModelLabel(it.id) + " · " + nativeAgentName(it.harness), true) },
                enabled && catalog.models.isNotEmpty(), onCoordinator,
            )
            if (!coordinator?.efforts.isNullOrEmpty()) StudioPicker(
                "协调思考强度", coordinatorEffort.ifBlank { "默认" },
                listOf(Triple("", "默认", true)) + coordinator!!.efforts.map { Triple(it, it, true) },
                enabled, onCoordinatorEffort,
            )
            StudioPicker(
                "执行模型", executor?.display ?: executorModel.ifBlank { "请选择" },
                catalog.models.map { Triple(it.id, studioModelLabel(it.id) + " · " + nativeAgentName(it.harness), true) },
                enabled && catalog.models.isNotEmpty(), onExecutor,
            )
            if (!executor?.efforts.isNullOrEmpty()) StudioPicker(
                "执行思考强度", executorEffort.ifBlank { "默认" },
                listOf(Triple("", "默认", true)) + executor!!.efforts.map { Triple(it, it, true) },
                enabled, onExecutorEffort,
            )
            StudioPicker(
                "本次权限", if (permission == "full") "完全访问" else "自动审批",
                listOf(Triple("auto", "自动审批", true), Triple("full", "完全访问", true)), enabled, onPermission,
            )
        }
    }
}

@Composable
private fun StudioPicker(
    label: String,
    selected: String,
    options: List<Triple<String, String, Boolean>>,
    enabled: Boolean,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, fontSize = 12.sp, color = NativeMuted)
        Box {
            OutlinedButton(
                onClick = { expanded = true }, enabled = enabled && options.isNotEmpty(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(selected, Modifier.weight(1f), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                ModernIcon(R.drawable.ic_lucide_chevron_down, modifier = Modifier.size(14.dp), tint = NativeMuted)
            }
            NativeDropdownMenu(expanded, { expanded = false }, modifier = Modifier.heightIn(max = 320.dp)) {
                options.forEach { option ->
                    DropdownMenuItem(onClick = { expanded = false; onSelect(option.first) }, enabled = option.third) {
                        Text(option.second, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}

private fun studioModelLabel(model: String): String {
    val harness = model.substringBefore("::", "")
    val name = model.substringAfter("::", model)
    return if (harness.isBlank() || harness == "codex") name else nativeAgentName(harness) + " · " + name
}

internal fun studioRunLabel(status: String): String = when (status) {
    "running" -> "执行中"
    "waiting_approval" -> "等待审批"
    "uncertain" -> "待确认"
    "completed" -> "已完成"
    "failed" -> "失败"
    "stopped" -> "已停止"
    "pending" -> "待执行"
    "skipped" -> "未执行"
    "interrupted" -> "已中断"
    else -> if (status.isBlank()) "未运行" else status
}

@Composable
internal fun studioStatusColor(status: String): Color = when (status) {
    "running" -> NativeAccent
    "completed" -> if (MaterialTheme.colors.isLight) Color(0xFF245F48) else Color(0xFF8ED7B6)
    "failed", "error", "errored" -> MaterialTheme.colors.error
    "waiting_approval", "uncertain", "stopped", "interrupted" ->
        if (MaterialTheme.colors.isLight) Color(0xFF8C621B) else Color(0xFFF0C97A)
    else -> NativeMuted
}

/** 交接时间是服务端给的 ISO 时间；解析失败就不显示，不猜一个当前时间。 */
internal fun studioHandoffTime(value: String): String {
    if (value.isBlank()) return ""
    return runCatching {
        java.text.DateFormat.getDateTimeInstance(
            java.text.DateFormat.SHORT, java.text.DateFormat.SHORT,
        ).format(java.util.Date.from(java.time.Instant.parse(value)))
    }.getOrDefault("")
}
