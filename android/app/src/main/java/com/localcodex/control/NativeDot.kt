package com.localcodex.control

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * Dot：一个网关范围内唯一的规划会话。服务端用固定 dot_key 保存同一条
 * workflow 与协调器线程，手机每次进来只 dot/open 取回同一个 id，再读
 * chat；项目只是本轮工作对象，随消息作为 projectPath 带上，聊天本身不绑项目。
 * 从工作流详情进来时带 targetWorkflowId，生成和应用都落在那条工作流上。
 * 生成与运行分开：应用只写定义，不启动执行。
 */
@Composable
internal fun NativeDot(
    vm: NativeViewModel,
    initialTargetWorkflowId: String = "",
    initialProjectPath: String = "",
    onBack: () -> Unit,
    onOpenWorkflow: (String) -> Unit,
    // 核验过的参与者会话进原生完整对话页：调用方负责 vm.openThread 并关掉管理页遮罩；
    // 未接线时本页直接 vm.openThread（管理页遮罩仍在，见接线说明）。
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
) {
    val connected = vm.state.connected
    val client = vm.client
    val active = LocalManagementPageActive.current
    val foreground = vm.uiForeground
    val scope = rememberCoroutineScope()

    // Bot 显示名只影响展示（执行身份不变）：Codex 默认徐俊平，其余默认 nativeAgentName；
    // 自定义名按当前 Harness 存本机偏好，切换 Harness 时丢弃未保存的编辑草稿。
    val context = LocalContext.current
    val botPrefs = remember { context.getSharedPreferences("native", Context.MODE_PRIVATE) }
    val botHarnessId = vm.state.harness.trim()
    var customBotName by remember(botHarnessId) {
        mutableStateOf(nativeDotBotCustomName(botPrefs, botHarnessId))
    }
    var editingBotName by remember(botHarnessId) { mutableStateOf(false) }
    var botNameDraft by remember(botHarnessId) { mutableStateOf("") }
    val botDisplayName = nativeDotBotDisplayName(botHarnessId, customBotName)
    val shownBotName = botDisplayName.ifBlank { "Bot" }
    val latestShownBotName by rememberUpdatedState(shownBotName)

    fun saveBotName() {
        val name = botNameDraft.trim().take(64)
        if (botHarnessId.isBlank() || name.isBlank()) return
        botPrefs.edit().putString(DOT_BOT_NAME_PREF_PREFIX + botHarnessId, name).apply()
        customBotName = name
        editingBotName = false
        botNameDraft = ""
    }

    fun cancelBotNameEdit() {
        editingBotName = false
        botNameDraft = ""
    }

    fun restoreBotName() {
        if (botHarnessId.isBlank()) return
        botPrefs.edit().remove(DOT_BOT_NAME_PREF_PREFIX + botHarnessId).apply()
        customBotName = ""
        editingBotName = false
        botNameDraft = ""
    }

    // chat.appliedWorkflow 只随当前草稿计划存在，新一轮生成后就没了；把最近一次
    // Bot 应用的工作流 id 记在本机，回来仍能进它的最近运行（真源仍是服务端 view）。
    fun persistDelegatedWorkflow(id: String) {
        val clean = id.trim()
        if (clean.isBlank() || botHarnessId.isBlank()) return
        botPrefs.edit().putString(DOT_LAST_WORKFLOW_PREF_PREFIX + botHarnessId, clean).apply()
    }

    fun persistedDelegatedWorkflow(): String =
        if (botHarnessId.isBlank()) "" else botPrefs.getString(DOT_LAST_WORKFLOW_PREF_PREFIX + botHarnessId, null)?.trim().orEmpty()

    val projects = remember(vm.state.projects, vm.state.sidebarProjects) {
        (vm.state.sidebarProjects + vm.state.projects).distinctBy { nativePath(it.path) }
    }
    var dot by remember(client) { mutableStateOf<StudioWorkflow?>(null) }
    var chat by remember(client) { mutableStateOf<StudioChat?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadError by remember(client) { mutableStateOf("") }
    var chatError by remember(client) { mutableStateOf("") }
    var revision by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var thinking by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var draft by rememberSaveable { mutableStateOf("") }
    var projectPath by rememberSaveable(initialProjectPath) { mutableStateOf(initialProjectPath) }
    var targetId by rememberSaveable(initialTargetWorkflowId) { mutableStateOf(initialTargetWorkflowId) }
    var chatRequestId by remember { mutableStateOf("") }
    var generateRequestId by remember { mutableStateOf("") }
    var applyRequestId by remember { mutableStateOf("") }
    var applied by remember(client) { mutableStateOf<StudioWorkflow?>(null) }
    var confirmApply by remember { mutableStateOf(false) }
    // Bot 委派的实际工作流最近运行（view 真源）：参与者会话只从这里经核验转入
    // 原生页，普通会话列表不收录这些隐藏步骤会话。工作流 id 来源见 delegatedWorkflowId。
    var delegatedView by remember(client) { mutableStateOf<WorkflowViewState?>(null) }
    var delegatedWorkflowId by rememberSaveable { mutableStateOf("") }
    var delegatedError by remember { mutableStateOf("") }
    var openingNodeId by remember { mutableStateOf("") }
    // 直播刷新持有者按连接归属：每条工作流独立 chat 游标、请求版本与截止时间，
    // 只在效果/协程里写，不在组合体正文回写。
    val liveState = remember(client) { NativeDotLiveState() }
    // 运行区展开的步骤 id（运行变化即重置）：置顶摘要与节点行共用这一份选择状态。
    var delegatedSelectedNodeId by rememberSaveable(delegatedView?.runId) { mutableStateOf("") }

    fun request(action: String, body: JSONObject?): Result<JSONObject> = try {
        Result.success(
            client?.let {
                if (body == null) it.nativeJson("GET", DOT_ROUTE + action)
                else it.nativeJson("POST", DOT_ROUTE + action, body)
            } ?: error("未连接电脑"),
        )
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        Result.failure(failure)
    }

    fun markDotRoundStarted() {
        liveState.roundDeadlineMs = System.currentTimeMillis() + DOT_ROUND_TIMEOUT_MS
    }

    fun dotChatPath(workflowId: String): String {
        val cursor = liveState.chatCursor(workflowId)
        return "chat?workflowId=" + dotEncode(workflowId) +
            cursor.takeIf { it.isNotBlank() }?.let { "&cursor=" + dotEncode(it) }.orEmpty()
    }

    // 事件、审批和发送回执可能同时到达。只接纳最后发出的快照。
    suspend fun refreshDotChat(workflowId: String, afterSend: Boolean = false) {
        val sequence = ++liveState.chatRequest
        val path = dotChatPath(workflowId)
        val result = withContext(Dispatchers.IO) { request(path, null) }
        if (sequence != liveState.chatRequest || workflowId != dot?.id) return
        result.onSuccess { json ->
            liveState.storeChatCursor(workflowId, json.dotChatCursor())
            if (!json.dotChatUnchanged()) {
                chat = json.studioChat()
                applied = json.optJSONObject("appliedWorkflow")?.studioWorkflow()
                applied?.id?.let { persistDelegatedWorkflow(it) }
            } else if (afterSend) {
                // 发送已接收，但上个回合的空闲快照可能还没更新。
                kotlinx.coroutines.delay(800)
                if (sequence == liveState.chatRequest) refreshDotChat(workflowId)
                return
            }
            val status = chat?.status
            val running = studioChatActive(status)
            if (running && !thinking) markDotRoundStarted()
            thinking = running
            chatError = if (status in DOT_CHAT_FAILED) "这一轮没有完成，可以重新发送。" else ""
        }.onFailure { chatError = it.message ?: "读取 $latestShownBotName 对话失败" }
        if (thinking && System.currentTimeMillis() > liveState.roundDeadlineMs) {
            chatError = "这一轮还没有结束，可以重新读取。"
            thinking = false
        }
    }

    /** 拉一次委派最近运行：view 只有完整结构，无游标，每次都是全量。 */
    suspend fun refreshDelegatedView(workflowId: String) {
        val sequence = ++liveState.viewRequest
        val loaded = withContext(Dispatchers.IO) {
            request("view?workflowId=" + dotEncode(workflowId) + "&runId=", null)
        }
        if (sequence != liveState.viewRequest || workflowId != delegatedWorkflowId) return
        loaded.onSuccess { delegatedView = it.workflowView(); delegatedError = "" }
            .onFailure { delegatedError = it.message ?: "读取最近运行失败" }
    }

    // 打开的是同一条全局会话：dot/open 已存在时只会返回原 workflow。
    LaunchedEffect(client, connected, active, revision) {
        if (!active) return@LaunchedEffect
        loading = true
        loadError = ""
        if (!connected) {
            loading = false
            return@LaunchedEffect
        }
        val opened = withContext(Dispatchers.IO) { request("dot/open", JSONObject()) }
        val workflow = opened.getOrNull()?.studioWorkflow()
        if (workflow == null) {
            loadError = opened.exceptionOrNull()?.message ?: "打开 $latestShownBotName 失败"
            loading = false
            return@LaunchedEffect
        }
        dot = workflow
        refreshDotChat(workflow.id)
        loading = false
    }

    // Bot 委派的实际工作流 id：目标工作流优先（从工作流页进来调整的就是它），
    // 其次 chat.appliedWorkflow / 刚应用的，最后本机记过的最近一次应用结果。
    // appliedWorkflow 不是常驻字段（新草稿生成后服务端不再返回），不能只靠它。
    LaunchedEffect(applied?.id, targetId, botHarnessId) {
        delegatedWorkflowId = targetId.trim().ifBlank {
            applied?.id?.trim().orEmpty().ifBlank { persistedDelegatedWorkflow() }
        }
    }

    // 最近运行真源走 view（与工作流详情同一端点，只有完整结构无游标）：一次带回最新运行的
    // runId、节点状态/模型/threadId 与项目路径；进入时读一次，运行中由直播订阅补拉。
    LaunchedEffect(client, connected, active, delegatedWorkflowId, revision) {
        delegatedView = null
        delegatedError = ""
        val workflowId = delegatedWorkflowId.takeIf(String::isNotBlank) ?: return@LaunchedEffect
        if (!active || !connected) return@LaunchedEffect
        refreshDelegatedView(workflowId)
    }

    // 直播订阅复用共享连接：只跟协调器线程与委派节点线程，事件合并后按游标补拉对话，
    // 委派运行中顺带全量补拉 view。页面未激活/不在前台/未连接时订阅效果不启动，不轮询。
    val liveThreadIds = remember(chat?.threadId, delegatedView?.nodes) {
        buildSet {
            chat?.threadId?.takeIf { it.isNotBlank() }?.let { add(it) }
            delegatedView?.nodes.orEmpty().forEach { node ->
                node.threadId.takeIf { it.isNotBlank() }?.let { add(it) }
            }
        }
    }
    val delegatedActive = delegatedView?.let { view ->
        studioRunActive(view.status) || view.nodes.any { studioNodeActive(it.status) }
    } ?: false
    NativeDotLiveRefresh(
        client = client,
        connected = connected,
        active = active,
        foreground = foreground,
        threadIds = liveThreadIds,
        watching = thinking || delegatedActive,
        onRefresh = { threadId ->
            val workflowId = dot?.id?.takeIf { it.isNotBlank() }
            if (workflowId != null) {
                val delegatedThreadIds = delegatedView?.nodes.orEmpty()
                    .mapNotNull { it.threadId.takeIf(String::isNotBlank) }
                    .toSet()
                val forDelegated = threadId != null && threadId in delegatedThreadIds
                if (!forDelegated) refreshDotChat(workflowId)
                val delegatedId = delegatedWorkflowId.takeIf { it.isNotBlank() }
                if (delegatedId != null && (forDelegated || threadId == null || !delegatedActive && threadId == chat?.threadId && !thinking)) {
                    refreshDelegatedView(delegatedId)
                }
            }
        },
    )

    /**
     * 点击“转到聊天”才转入：先核验 actor-session，再调 open-workflow 解除隐藏，
     * 返回同一 id 才用节点模型/项目打开原生会话；不通过只报错，不打开、不发消息。
     */
    fun openDelegatedNode(node: WorkflowViewNode) {
        val view = delegatedView ?: return
        val api = client ?: return
        if (!connected || openingNodeId.isNotBlank()) return
        if (delegatedWorkflowId.isBlank() || view.runId.isBlank() || node.id.isBlank() || node.threadId.isBlank()) return
        openingNodeId = node.id
        delegatedError = ""
        scope.launch {
            val result = transferWorkflowActorThread(
                api, delegatedWorkflowId, view.runId, node.id, node.threadId,
            )
            openingNodeId = ""
            result.onSuccess { threadId ->
                openWorkflowActorThread(
                    context, vm, onOpenThread,
                    WorkflowActorThreadTarget(
                        threadId = threadId,
                        title = node.title,
                        projectPath = view.projectPath,
                        status = node.status,
                        model = node.model,
                        effort = node.effort,
                    ),
                )
            }.onFailure {
                delegatedError = it.message ?: "转入聊天失败"
            }
        }
    }

    fun selectProject(path: String) {
        projectPath = path
        // 计划是在旧项目里生成的：切换后不再把旧预览挂到本轮上，重新生成即可。
        if (chat?.plan != null) chat = chat?.copy(plan = null)
    }

    fun submit(generate: Boolean) {
        val workflow = dot ?: return
        if (busy || thinking || !connected) return
        val text = draft.trim()
        if (!generate && text.isBlank()) return
        busy = true
        error = ""
        chatError = ""
        scope.launch {
            val requestId = if (generate) {
                if (generateRequestId.isBlank()) generateRequestId = studioRequestId("dot-gen")
                generateRequestId
            } else {
                if (chatRequestId.isBlank()) chatRequestId = studioRequestId("dot-chat")
                chatRequestId
            }
            val body = JSONObject()
                .put("workflowId", workflow.id)
                .put("requestId", requestId)
                .put("text", text)
                .apply {
                    if (projectPath.isNotBlank()) put("projectPath", projectPath)
                    if (targetId.isNotBlank()) put("targetWorkflowId", targetId)
                }
            val action = if (generate) "workflows/generate" else "workflows/chat"
            val sent = withContext(Dispatchers.IO) { request(action, body) }
            if (sent.isFailure) {
                busy = false
                error = sent.exceptionOrNull()?.message ?: "发送消息失败"
                return@launch
            }
            if (generate) generateRequestId = "" else {
                chatRequestId = ""
                draft = ""
            }
            busy = false
            val receipt = sent.getOrThrow()
            if (receipt.optString("state") in DOT_CHAT_FAILED) {
                error = "发送失败，请重新发送。"
                return@launch
            }
            applied = null
            val threadId = receipt.optString("threadId")
            if (threadId.isNotBlank()) chat = chat?.copy(threadId = threadId)
            markDotRoundStarted()
            thinking = true
            refreshDotChat(workflow.id, afterSend = true)
        }
    }

    /** 确认后只写定义：新计划生成普通工作流，带目标时改写那条工作流的下一次执行定义。 */
    fun applyPlan() {
        val workflow = dot ?: return
        val plan = chat?.plan ?: return
        if (busy) return
        busy = true
        error = ""
        if (applyRequestId.isBlank()) applyRequestId = studioRequestId("dot-apply")
        scope.launch {
            val body = JSONObject()
                .put("workflowId", workflow.id)
                .put("requestId", applyRequestId)
                .apply {
                    if (projectPath.isNotBlank()) put("projectPath", projectPath)
                    if (targetId.isNotBlank()) put("targetWorkflowId", targetId)
                }
            val saved = withContext(Dispatchers.IO) { request("dot/apply", body) }
            busy = false
            confirmApply = false
            val result = saved.getOrNull()?.studioWorkflow()
            if (result == null) {
                error = saved.exceptionOrNull()?.message ?: "保存工作流失败"
                return@launch
            }
            if (plan.steps.isEmpty()) return@launch
            applyRequestId = ""
            applied = result
            persistDelegatedWorkflow(result.id)
            chat = chat?.copy(plan = null)
        }
    }

    fun resolveApproval(approval: StudioApproval, decision: String, answers: JSONObject?, runId: String? = null) {
        val workflow = dot ?: return
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            val body = JSONObject().put("approvalId", approval.id)
            if (runId == null) body.put("workflowId", workflow.id) else body.put("runId", runId)
            if (answers != null) body.put("answers", answers) else body.put("decision", decision)
            val submitted = withContext(Dispatchers.IO) { request(if (runId == null) "workflows/approve" else "runs/approve", body) }
            if (submitted.isFailure) {
                busy = false
                error = submitted.exceptionOrNull()?.message ?: "提交审批失败"
                return@launch
            }
            // 审批后立刻补拉：对话走游标确认新状态，委派运行走 view 全量，不等下一次事件。
            refreshDotChat(workflow.id)
            delegatedWorkflowId.takeIf { it.isNotBlank() }?.let { refreshDelegatedView(it) }
            busy = false
        }
    }

    val plan = chat?.plan
    val messages = chat?.messages.orEmpty().mapNotNull { message ->
        val role = message.first
        val shown = if (role == "user") message.second else nativeDotDisplayText(message.second)
        if (shown.isBlank()) null else role to shown
    }
    val canGenerate = connected && !busy && !thinking && messages.any { it.first == "user" }
    val canSend = connected && !busy && !thinking && draft.isNotBlank()
    val projectLabel = projects.firstOrNull { nativePath(it.path) == nativePath(projectPath) }?.name
        ?: projectPath.trimEnd('/').substringAfterLast('/').ifBlank { "不指定项目" }
    val listState = rememberLazyListState()

    LaunchedEffect(chat?.messages?.size, plan != null, thinking, applied?.id, chatError, error) {
        withFrameNanos {}
        val count = listState.layoutInfo.totalItemsCount
        if (count > 0) listState.scrollToItem(count - 1)
    }

    NativeManagementPage(
        "Bot", "", onBack,
        modifier = Modifier.testTag("dotPage"),
        actions = {
            ChromeButton(
                R.drawable.ic_lucide_rotate_cw, "重新读取", { revision++ },
                enabled = connected && !busy && !thinking,
            )
        },
        pinnedContent = {
            if (editingBotName) {
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    OutlinedTextField(
                        value = botNameDraft,
                        onValueChange = { botNameDraft = it },
                        label = { Text("Bot 显示名") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().testTag("dotBotNameInput"),
                    )
                    Row(
                        Modifier.align(Alignment.End),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        TextButton(
                            onClick = ::restoreBotName,
                            modifier = Modifier.testTag("dotBotNameRestore"),
                        ) { Text("恢复默认") }
                        TextButton(
                            onClick = ::cancelBotNameEdit,
                            modifier = Modifier.testTag("dotBotNameCancel"),
                        ) { Text("取消") }
                        TextButton(
                            onClick = ::saveBotName,
                            enabled = botHarnessId.isNotBlank() && botNameDraft.isNotBlank(),
                            modifier = Modifier.testTag("dotBotNameSave"),
                        ) { Text("保存") }
                    }
                }
            } else if (botHarnessId.isNotBlank()) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = botDisplayName,
                        modifier = Modifier.testTag("dotBotName"),
                        fontSize = 13.sp, fontWeight = FontWeight.Medium, color = NativeInk,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    val harnessLabel = nativeAgentName(botHarnessId)
                    if (harnessLabel.isNotBlank() && harnessLabel != botDisplayName) Text(
                        text = harnessLabel, fontSize = 12.sp, color = NativeMuted,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.weight(1f))
                    TextButton(
                        onClick = { botNameDraft = botDisplayName; editingBotName = true },
                        modifier = Modifier.testTag("dotBotNameEdit"),
                    ) { Text("改名") }
                }
            }
        },
    ) {
        when {
            loading && dot == null -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
            }
            loadError.isNotBlank() && dot == null -> {
                DotNotice(loadError, onRetry = { revision++ })
            }
            dot == null -> {
                DotNotice(if (connected) "$shownBotName 暂不可用" else "未连接电脑", isError = false)
            }
            else -> {
                // 运行摘要置顶在聊天滚动区上方：只在活动/等待/错误时显示，键盘升起时收起不挤占聊天。
                val delegatedRun = delegatedView?.takeIf { it.runId.isNotBlank() }
                val delegatedSummary = delegatedRun?.let { nativeDotRunSummary(it) }
                val keyboardVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0
                if (delegatedRun != null && delegatedSummary != null && delegatedSummary.pinned && !keyboardVisible) {
                    val currentNodeId = delegatedSummary.currentNodeId
                    DotDelegatedRunSummary(
                        summary = delegatedSummary,
                        expanded = currentNodeId.isNotBlank() && delegatedSelectedNodeId == currentNodeId,
                        onClick = currentNodeId.takeIf(String::isNotBlank)?.let { nodeId ->
                            { delegatedSelectedNodeId = if (delegatedSelectedNodeId == nodeId) "" else nodeId }
                        },
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp).fillMaxWidth(),
                    )
                }
                LazyColumn(
                    Modifier.weight(1f).fillMaxWidth().testTag("dotChat"),
                    state = listState,
                    contentPadding = nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 18.dp)),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    if (!connected) item { DotNotice("未连接电脑", isError = false) }
                    if (error.isNotBlank()) item { DotNotice(error, onRetry = null) }
                    if (chatError.isNotBlank()) item { DotNotice(chatError, onRetry = { revision++ }) }
                    if (targetId.isNotBlank()) item {
                        Row(
                            Modifier.fillMaxWidth().clip(Radius.Field).background(NativeWash)
                                .padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ModernIcon(R.drawable.ic_lucide_git_branch, null, Modifier.size(15.dp), NativeMuted)
                            Text(
                                "调整当前工作流", Modifier.weight(1f).padding(start = 8.dp),
                                fontSize = 12.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                            IconButton(
                                onClick = { targetId = ""; if (chat?.plan != null) chat = chat?.copy(plan = null) },
                                enabled = !busy && !thinking,
                                modifier = Modifier.size(40.dp),
                            ) { ModernIcon(R.drawable.ic_lucide_x, "改为新建工作流", Modifier.size(15.dp), NativeMuted) }
                        }
                    }
                    if (messages.isEmpty() && chatError.isBlank() && !thinking && !loading) item {
                        Column(
                            Modifier.fillMaxWidth().padding(top = 20.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            DOT_SUGGESTIONS.forEach { suggestion ->
                                Text(
                                    suggestion,
                                    Modifier.fillMaxWidth().clip(Radius.Field).background(NativeWash)
                                        .clickable { draft = suggestion }
                                        .padding(horizontal = 14.dp, vertical = 11.dp),
                                    fontSize = 14.sp, lineHeight = 20.sp, color = NativeInk,
                                )
                            }
                        }
                    }
                    itemsIndexed(messages, key = { index, _ -> "dot-msg:$index" }) { _, (role, text) ->
                        if (role == "user") DotUserMessage(vm, text) else DotReply(vm, text, shownBotName)
                    }
                    delegatedRun?.takeIf { it.runId.isNotBlank() }?.let { run ->
                        itemsIndexed(run.approvals, key = { _, item -> "dot-run-approval:${run.runId}:${item.id}" }) { _, approval ->
                            DotApprovalCard(approval, enabled = connected && !busy) { decision, answers ->
                                resolveApproval(approval, decision, answers, run.runId)
                            }
                        }
                    }
                    itemsIndexed(chat?.approvals.orEmpty(), key = { _, it -> "dot-approval:${it.id}" }) { _, approval ->
                        DotApprovalCard(approval, enabled = connected && !busy) { decision, answers ->
                            resolveApproval(approval, decision, answers)
                        }
                    }
                    if (plan != null) {
                        item { SettingsSectionLabel(if (targetId.isBlank()) "新工作流" else "下一轮定义") }
                        item { DotPlanSummary(plan, enabled = connected && !busy && !thinking) { confirmApply = true } }
                        itemsIndexed(plan.steps, key = { _, step -> "dot-step:${step.id}" }) { index, step ->
                            DotPlanStep(index + 1, step)
                        }
                    }
                    applied?.let { saved ->
                        item {
                            NativeSettingsGroup {
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                                        .padding(horizontal = 14.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            saved.title, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                                        )
                                        Text("已保存", fontSize = 12.sp, color = NativeMuted)
                                    }
                                    TextButton(onClick = { onOpenWorkflow(saved.id) }) { Text("打开") }
                                }
                            }
                        }
                    }
                    // Bot → 委派的最近运行：保留全部步骤（含无 threadId），行内展开只读详情；
                    // 已结束且有会话才给“转到聊天”，点击才核验+转入（见 openDelegatedNode）。
                    delegatedRun?.let { run ->
                        val runEnded = workflowActorTransferEnded(run.status)
                        item(key = "dot-delegated-label:${run.runId}") {
                            SettingsSectionLabel(
                                listOfNotNull(
                                    "最近运行",
                                    studioRunLabel(run.status).takeIf(String::isNotBlank),
                                    delegatedSummary?.progress?.takeIf(String::isNotBlank),
                                ).joinToString(" · ")
                            )
                        }
                        itemsIndexed(run.nodes, key = { _, node -> "dot-delegated:${run.runId}:${node.id}" }) { _, node ->
                            val expanded = node.id.isNotBlank() && delegatedSelectedNodeId == node.id
                            DotDelegatedNodeRow(
                                node = node,
                                expanded = expanded,
                                onToggle = {
                                    delegatedSelectedNodeId = if (expanded) "" else node.id
                                },
                                modifier = Modifier.testTag("dotDelegatedNode:" + node.id),
                                trailing = {
                                    if (runEnded && node.threadId.isNotBlank()) TextButton(
                                        onClick = { openDelegatedNode(node) },
                                        enabled = connected && openingNodeId.isBlank(),
                                        modifier = Modifier.testTag("dotDelegatedTransferToChat:" + node.id),
                                    ) { Text(if (openingNodeId == node.id) "转入中…" else "转到聊天") }
                                },
                                detail = if (expanded) {
                                    { DotDelegatedNodeDetail(vm, node) }
                                } else null,
                            )
                        }
                    }
                    if (delegatedError.isNotBlank()) item(key = "dot-delegated-error") {
                        DotNotice(delegatedError, onRetry = null)
                    }
                    if (thinking) item {
                        NativeChatProcessing("$shownBotName 正在思考", Modifier.testTag("dotThinking"))
                    }
                }

                NativeComposerSurface(
                    Modifier.imePadding().padding(horizontal = 12.dp, vertical = 8.dp).fillMaxWidth(),
                    kind = NativeGlassKind.INSET,
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Box(Modifier.fillMaxWidth().heightIn(min = 44.dp, max = 132.dp)) {
                            if (draft.isEmpty()) Text(
                                "告诉 $shownBotName 要做什么", Modifier.padding(horizontal = 4.dp, vertical = 10.dp),
                                fontSize = 16.sp, color = NativeMuted,
                            )
                            BasicTextField(
                                value = draft,
                                onValueChange = { draft = it },
                                modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).testTag("dotInput"),
                                textStyle = TextStyle(color = NativeInk, fontSize = 16.sp, lineHeight = 22.sp),
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            DotProjectPicker(
                                label = projectLabel,
                                projects = projects,
                                selected = projectPath,
                                enabled = connected && !busy && !thinking,
                                onSelect = ::selectProject,
                            )
                            Spacer(Modifier.weight(1f))
                            TextButton(
                                onClick = { submit(generate = true) },
                                enabled = canGenerate,
                                modifier = Modifier.testTag("dotGenerate"),
                            ) { Text("生成") }
                            IconButton(
                                onClick = { submit(generate = false) },
                                enabled = canSend,
                                modifier = Modifier.testTag("dotSend"),
                            ) { ModernIcon(R.drawable.ic_lucide_arrow_up, "发送", Modifier.size(21.dp)) }
                        }
                    }
                }
            }
        }
    }

    if (confirmApply && plan != null) NativeAlertDialog(
        onDismissRequest = { if (!busy) confirmApply = false },
        title = { Text(if (targetId.isBlank()) "保存为新工作流" else "更新工作流") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(plan.title.ifBlank { "工作流" }, fontWeight = FontWeight.Medium)
                Text("不会开始执行。", fontSize = 13.sp, color = NativeMuted)
            }
        },
        confirmButton = {
            TextButton(onClick = { applyPlan() }, enabled = !busy, modifier = Modifier.testTag("dotApply")) {
                Text(if (busy) "保存中…" else "保存")
            }
        },
        dismissButton = {
            TextButton(onClick = { confirmApply = false }, enabled = !busy) { Text("取消") }
        },
    )
}

internal const val DOT_BOT_NAME_PREF_PREFIX = "botName:"
internal const val DOT_LAST_WORKFLOW_PREF_PREFIX = "dotLastWorkflow:"

/** Bot 显示名默认值：Codex 为徐俊平，其余为 nativeAgentName；无 Harness 时为空。 */
internal fun nativeDotBotDefaultName(harnessId: String): String {
    val id = harnessId.trim()
    if (id.isBlank()) return ""
    if (id == "codex") return "徐俊平"
    return nativeAgentName(id)
}

/** 显示名解析：当前 Harness 的自定义名（去空白、封顶 64 字）优先，否则默认名。 */
internal fun nativeDotBotDisplayName(harnessId: String, customName: String?): String {
    val id = harnessId.trim()
    if (id.isBlank()) return ""
    val custom = customName?.trim()?.take(64).orEmpty()
    return custom.ifBlank { nativeDotBotDefaultName(id) }
}

/** 读取某 Harness 已保存的自定义显示名；没有则为空串。 */
internal fun nativeDotBotCustomName(prefs: SharedPreferences, harnessId: String): String {
    val id = harnessId.trim()
    if (id.isBlank()) return ""
    return prefs.getString(DOT_BOT_NAME_PREF_PREFIX + id, null)?.trim()?.take(64).orEmpty()
}

private const val DOT_ROUTE = "/api/console-management/workflow-studio/"
private const val DOT_ROUND_TIMEOUT_MS = 180_000L

private val DOT_CHAT_FAILED = setOf("error", "failed", "interrupted", "command_unknown")

private val DOT_SUGGESTIONS = listOf(
    "把这件事拆成可执行的步骤",
    "先问清范围，再给出计划",
    "排查这个问题并给出修复方案",
)

private fun dotEncode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")

/**
 * 生成指令要求模型只输出 JSON。计划本身单独渲染，正文里那段裸 JSON 或
 * 代码块不再重复一遍；其余讨论文字原样保留。
 */
internal fun nativeDotDisplayText(text: String): String {
    val withoutFence = Regex("```(?:json)?\\s*[\\s\\S]*?```", RegexOption.IGNORE_CASE).replace(text, "").trim()
    var start = withoutFence.indexOf('{')
    while (start >= 0) {
        val end = dotBalancedObjectEnd(withoutFence, start)
        if (end > start) {
            val parsed = runCatching { JSONObject(withoutFence.substring(start, end)) }.getOrNull()
            if (parsed?.optJSONArray("steps") != null) {
                return (withoutFence.substring(0, start) + withoutFence.substring(end)).trim()
            }
            start = withoutFence.indexOf('{', end)
        } else {
            start = withoutFence.indexOf('{', start + 1)
        }
    }
    return withoutFence
}

/** 从 start 处的 '{' 找到配对的 '}'；跳过字符串里的括号，找不到返回 -1。 */
private fun dotBalancedObjectEnd(source: String, start: Int): Int {
    var depth = 0
    var quoted = false
    var escaped = false
    for (index in start until source.length) {
        val char = source[index]
        if (quoted) {
            when {
                escaped -> escaped = false
                char == '\\' -> escaped = true
                char == '"' -> quoted = false
            }
            continue
        }
        when (char) {
            '"' -> quoted = true
            '{' -> depth++
            '}' -> if (--depth == 0) return index + 1
        }
    }
    return -1
}

@Composable
private fun DotUserMessage(vm: NativeViewModel, text: String) {
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
        Box(
            Modifier.fillMaxWidth(0.88f).clip(Radius.Card).background(NativeWash)
                .padding(horizontal = 14.dp, vertical = 10.dp),
        ) { NativeRichText(vm, text) }
    }
}

@Composable
private fun DotReply(vm: NativeViewModel, text: String, authorName: String) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(authorName, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
        NativeRichText(vm, text)
    }
}

@Composable
private fun DotPlanSummary(plan: StudioWorkflow, enabled: Boolean, onApply: () -> Unit) {
    NativeSettingsGroup {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                plan.title.ifBlank { "工作流" }, fontSize = 16.sp, lineHeight = 22.sp,
                fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            if (plan.goal.isNotBlank()) Text(
                plan.goal, fontSize = 13.sp, lineHeight = 19.sp, color = NativeMuted,
                maxLines = 3, overflow = TextOverflow.Ellipsis,
            )
            Text("${plan.steps.size} 步", fontSize = 12.sp, color = NativeMuted)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onApply, enabled = enabled) { Text("应用计划") }
            }
        }
    }
}

@Composable
private fun DotPlanStep(index: Int, step: StudioStep) {
    NativeSettingsGroup {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 11.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier.size(22.dp).clip(Radius.Chip).background(NativeWash),
                contentAlignment = Alignment.Center,
            ) { Text("$index", fontSize = 11.sp, color = NativeMuted) }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    step.title.ifBlank { "未命名步骤" }, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                if (step.instruction.isNotBlank()) Text(
                    step.instruction, fontSize = 12.sp, lineHeight = 18.sp, color = NativeMuted,
                    maxLines = 4, overflow = TextOverflow.Ellipsis,
                )
                if (step.acceptance.isNotBlank()) Text(
                    "验收：" + step.acceptance, fontSize = 11.sp, lineHeight = 16.sp,
                    color = NativeMuted, maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun DotApprovalCard(approval: StudioApproval, enabled: Boolean, submit: (String, JSONObject?) -> Unit) {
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
                        modifier = Modifier.fillMaxWidth(),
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

internal enum class DotRunSummaryKind { RUNNING, WAITING, ERROR, OTHER }

/** 置顶摘要的纯投影（不可变值）：组件只渲染它，选择状态仍由 NativeDot 持有。 */
internal data class DotRunSummary(
    val kind: DotRunSummaryKind,
    val status: String,
    val headline: String,
    val meta: String,
    val progress: String,
    val currentNodeId: String,
    val pinned: Boolean,
)

private val DOT_DELEGATED_FAILED_STATUSES = setOf("failed", "error", "errored", "interrupted")

/**
 * 运行摘要投影：错误优先，未失败的错误文本不抢当前动作；等待次之，其次运行中步骤。
 * 无活动且无错误时不置顶（pinned=false），终态由列表运行区标题展示。
 */
internal fun nativeDotRunSummary(run: WorkflowViewState): DotRunSummary {
    val nodes = run.nodes
    val failedNode = nodes.firstOrNull { it.status in DOT_DELEGATED_FAILED_STATUSES }
    val errorNode = failedNode ?: nodes.firstOrNull { it.error.isNotBlank() }
    val waitingNode = nodes.firstOrNull { it.status == "waiting_approval" }
    val runningNode = nodes.firstOrNull { it.status == "running" }
        ?: nodes.firstOrNull { studioNodeActive(it.status) }
    val currentNode = waitingNode ?: runningNode ?: errorNode
    val errorText = run.error.ifBlank { errorNode?.error.orEmpty() }
    val progress = if (nodes.isEmpty()) "" else "${nodes.count { it.status == "completed" }}/${nodes.size} 步"
    val kind: DotRunSummaryKind
    val headline: String
    when {
        errorText.isNotBlank() && (run.error.isNotBlank() || failedNode != null) -> {
            kind = DotRunSummaryKind.ERROR
            headline = errorText
        }
        run.approvals.isNotEmpty() || waitingNode != null || run.status == "waiting_approval" -> {
            kind = DotRunSummaryKind.WAITING
            headline = run.approvals.firstOrNull()?.title ?: waitingNode?.let { it.activity.ifBlank { it.title }.ifBlank { "步骤" } }
                ?: studioRunLabel(run.status)
        }
        runningNode != null || studioRunActive(run.status) -> {
            kind = DotRunSummaryKind.RUNNING
            headline = runningNode?.let { it.activity.ifBlank { it.title }.ifBlank { "步骤" } }
                ?: run.title.ifBlank { studioRunLabel(run.status) }
        }
        else -> {
            kind = DotRunSummaryKind.OTHER
            headline = run.title.ifBlank { studioRunLabel(run.status) }
        }
    }
    val statusLabel = studioRunLabel(if (kind == DotRunSummaryKind.WAITING) "waiting_approval" else run.status)
    val meta = listOfNotNull(
        statusLabel.takeIf { it.isNotBlank() && it != headline },
        progress.takeIf(String::isNotBlank),
    ).joinToString(" · ")
    return DotRunSummary(
        kind = kind,
        status = run.status,
        headline = headline,
        meta = meta,
        progress = progress,
        currentNodeId = currentNode?.id.orEmpty(),
        pinned = kind != DotRunSummaryKind.OTHER || run.error.isNotBlank() || failedNode != null,
    )
}

@Composable
private fun DotDelegatedRunSummary(
    summary: DotRunSummary,
    expanded: Boolean,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    NativeSettingsGroup(modifier) {
        Row(
            Modifier.fillMaxWidth()
                .then(onClick?.let { action -> Modifier.clickable { action() } } ?: Modifier)
                .padding(horizontal = 14.dp, vertical = 10.dp)
                .testTag("dotDelegatedSummary"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            val tint = when (summary.kind) {
                DotRunSummaryKind.ERROR -> MaterialTheme.colors.error
                DotRunSummaryKind.WAITING -> studioStatusColor("waiting_approval")
                DotRunSummaryKind.RUNNING -> studioStatusColor("running")
                DotRunSummaryKind.OTHER -> studioStatusColor(summary.status)
            }
            ModernIcon(
                when (summary.kind) {
                    DotRunSummaryKind.ERROR -> R.drawable.ic_lucide_circle_alert
                    DotRunSummaryKind.WAITING -> R.drawable.ic_lucide_clock_3
                    DotRunSummaryKind.RUNNING -> R.drawable.ic_lucide_activity
                    DotRunSummaryKind.OTHER ->
                        if (summary.status in DOT_DELEGATED_FAILED_STATUSES) R.drawable.ic_lucide_circle_alert
                        else R.drawable.ic_lucide_check
                },
                null, Modifier.size(16.dp), tint,
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    summary.headline, fontSize = 13.sp, lineHeight = 18.sp,
                    fontWeight = FontWeight.Medium, color = NativeInk,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                if (summary.meta.isNotBlank()) Text(
                    summary.meta, fontSize = 12.sp, color = NativeMuted,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            if (onClick != null) ModernIcon(
                if (expanded) R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,
                if (expanded) "收起步骤详情" else "展开步骤详情",
                Modifier.size(16.dp), NativeMuted,
            )
        }
    }
}

@Composable
private fun DotDelegatedNodeRow(
    node: WorkflowViewNode,
    expanded: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
    trailing: @Composable () -> Unit = {},
    detail: (@Composable () -> Unit)? = null,
) {
    NativeSettingsGroup(modifier) {
        Column {
            Row(
                Modifier.fillMaxWidth().clickable { onToggle() }
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        node.title.ifBlank { "步骤" }, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                        color = NativeInk, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    val meta = listOfNotNull(
                        nativeChatWorkflowModel(node.model).takeIf(String::isNotBlank),
                        studioRunLabel(node.status).takeIf(String::isNotBlank),
                    ).joinToString(" · ")
                    if (meta.isNotBlank()) Text(
                        meta, fontSize = 12.sp, color = NativeMuted,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    if (studioNodeActive(node.status) && node.activity.isNotBlank()) Text(
                        node.activity, fontSize = 12.sp, color = NativeMuted,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
                trailing()
                ModernIcon(
                    if (expanded) R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,
                    if (expanded) "收起步骤详情" else "展开步骤详情",
                    Modifier.size(16.dp), NativeMuted,
                )
            }
            if (expanded) detail?.invoke()
        }
    }
}

/** 页内只读详情：只显示节点已有字段，不发请求、不弹窗；点行再次收起。 */
@Composable
private fun DotDelegatedNodeDetail(
    vm: NativeViewModel,
    node: WorkflowViewNode,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (node.activity.isNotBlank()) DotDelegatedDetailSection("当前动作") {
            Text(node.activity, fontSize = 13.sp, lineHeight = 19.sp, color = NativeMuted)
        }
        if (node.task.isNotBlank()) DotDelegatedDetailSection("任务") {
            NativeRichText(vm, node.task)
        }
        if (node.result.isNotBlank()) DotDelegatedDetailSection("结果") {
            NativeRichText(vm, node.result)
        }
        if (node.error.isNotBlank()) DotDelegatedDetailSection("阻塞") {
            Text(node.error, fontSize = 13.sp, lineHeight = 19.sp, color = MaterialTheme.colors.error)
        }
        if (node.acceptance.isNotBlank()) DotDelegatedDetailSection("验收") {
            Text(node.acceptance, fontSize = 13.sp, lineHeight = 19.sp, color = NativeMuted)
        }
    }
}

@Composable
private fun DotDelegatedDetailSection(label: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = NativeMuted)
        content()
    }
}

@Composable
private fun DotProjectPicker(
    label: String,
    projects: List<Project>,
    selected: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.clip(Radius.Chip)
                .clickable(enabled = enabled && projects.isNotEmpty()) { expanded = true }
                .padding(horizontal = 10.dp, vertical = 6.dp)
                .testTag("dotProject"),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ModernIcon(R.drawable.ic_lucide_folder, null, Modifier.size(14.dp), NativeMuted)
            Text(
                label, fontSize = 12.sp, color = if (enabled) NativeMuted else NativeMuted.copy(alpha = .5f),
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 150.dp),
            )
        }
        NativeDropdownMenu(expanded, { expanded = false }, modifier = Modifier.heightIn(max = 320.dp)) {
            projects.forEach { project ->
                DropdownMenuItem(onClick = {
                    expanded = false
                    onSelect(project.path)
                }) {
                    val name = project.name.ifBlank { project.path.trimEnd('/').substringAfterLast('/') }
                    Column {
                        Text(name, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (nativePath(project.path) == nativePath(selected)) {
                            Text("当前", fontSize = 11.sp, color = NativeMuted)
                        }
                    }
                }
            }
            if (selected.isNotBlank()) DropdownMenuItem(onClick = {
                expanded = false
                onSelect("")
            }) { Text("不指定项目", fontSize = 13.sp) }
        }
    }
}

@Composable
private fun DotNotice(text: String, onRetry: (() -> Unit)? = null, isError: Boolean = true) {
    NativeSettingsGroup {
        Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text, Modifier.weight(1f),
                color = if (isError) MaterialTheme.colors.error else NativeMuted,
                fontSize = 14.sp, lineHeight = 20.sp,
            )
            if (onRetry != null) TextButton(onClick = onRetry) { Text("重试") }
        }
    }
}
