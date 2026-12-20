package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date
import java.util.Locale

private data class WorkflowRun(
    val id: String,
    val name: String,
    val status: String,
    val tokens: Long,
    val createdAt: Long,
    val done: Int,
    val total: Int,
)

private data class WorkflowStep(
    val id: String,
    val title: String,
    val phase: String,
    val status: String,
    val actor: String,
    val tokens: Long,
    val error: String,
)

private data class WorkflowDetail(
    val run: WorkflowRun,
    val phases: List<String>,
    val steps: List<WorkflowStep>,
    val actors: List<Pair<String, String>>,
    val report: List<Pair<String, List<String>>>,
    val error: String,
)

/** 详情写入与列表快照的先后票号：列表读返回时，票号已前进的 id 以详情结果为准。 */
private class WorkflowRunStamps {
    private var last = 0
    private val written = mutableMapOf<String, Int>()
    fun write(id: String) { written[id] = ++last }
    fun snapshot() = last
    fun writtenAfter(id: String, snapshot: Int) = (written[id] ?: 0) > snapshot
}

private fun JSONObject.text(key: String): String =
    optString(key).trim().takeUnless { it == "null" }.orEmpty()

private fun JSONArray?.objects(): List<JSONObject> =
    if (this == null) emptyList() else (0 until length()).mapNotNull(::optJSONObject)

private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else
    (0 until length()).mapNotNull { index ->
        when (val item = opt(index)) {
            is String -> item.trim()
            is JSONObject -> listOf("text", "title", "message", "summary")
                .map(item::text).firstOrNull(String::isNotBlank)
            else -> null
        }?.takeIf(String::isNotBlank)
    }

private fun JSONObject.workflowRun(): WorkflowRun {
    val counts = optJSONObject("steps") ?: optJSONObject("progress")
    val id = text("id")
    return WorkflowRun(
        id, text("name").ifBlank { "工作流 " + id.takeLast(8) }, text("status"),
        optLong("spentTokens"), optLong("createdAt"), counts?.optInt("done") ?: 0,
        counts?.optInt("total") ?: 0,
    )
}

private fun JSONObject.workflowDetail() = WorkflowDetail(
    run = workflowRun(),
    phases = optJSONArray("phases").strings(),
    steps = optJSONArray("nodes").objects().mapIndexed { index, node ->
        val kind = node.text("kind").ifBlank { node.text("type") }
        WorkflowStep(
            id = node.text("id").ifBlank { "step-$index" },
            title = when (kind) {
                "ask" -> "子代理任务"
                "world-run" -> "运行工具"
                "submit" -> "提交结果"
                else -> kind.ifBlank { "步骤 ${index + 1}" }
            },
            phase = node.text("phase"),
            status = node.text("status"),
            actor = node.text("actor"),
            tokens = node.optLong("tokens"),
            error = node.text("error"),
        )
    },
    actors = optJSONArray("actors").objects().map { it.text("name") to it.text("model") },
    report = listOf(
        "结论" to listOfNotNull(text("conclusion").takeIf(String::isNotBlank)),
        "发现" to optJSONArray("findings").strings(),
        "已验证" to optJSONArray("verified").strings(),
        "未覆盖" to optJSONArray("notCovered").strings(),
    ),
    error = text("error"),
)

private fun workflowComplete(status: String) = status in setOf("completed", "settled", "done")
private fun workflowActive(status: String) = status in setOf("running", "executing", "waiting_approval", "pending")
private fun workflowStepActive(status: String) = status in setOf("running", "executing", "waiting_approval")
private fun workflowStepAttention(status: String) = status in setOf("errored", "failed", "error", "interrupted")

private fun workflowStatusLabel(status: String): String = when (status) {
    "running", "executing" -> "运行中"
    "completed", "settled", "done" -> "已完成"
    "errored", "failed", "error" -> "失败"
    "stopped", "cancelled" -> "已停止"
    "interrupted" -> "已中断"
    "pending", "queued", "waiting" -> "等待中"
    "waiting_approval" -> "等待审批"
    "skipped" -> "已跳过"
    else -> "状态未知"
}

@Composable
private fun workflowStatusColor(status: String): Color = when (status) {
    "running", "executing" -> NativeAccent
    "completed", "settled", "done" ->
        if (MaterialTheme.colors.isLight) Color(0xFF245F48) else Color(0xFF8ED7B6)
    "errored", "failed", "error" -> MaterialTheme.colors.error
    "waiting_approval", "stopped", "cancelled", "interrupted" ->
        if (MaterialTheme.colors.isLight) Color(0xFF8C621B) else Color(0xFFF0C97A)
    else -> NativeMuted
}

private fun workflowTokens(value: Long): String = when {
    value >= 1_000_000 -> String.format(Locale.ROOT, "%.1fM", value / 1_000_000.0)
    value >= 1_000 -> "${value / 1_000}k"
    else -> value.toString()
}

private fun workflowDate(value: Long): String = DateFormat.getDateTimeInstance(
    DateFormat.SHORT, DateFormat.SHORT,
).format(Date(value))

private val workflowPageFrame: NativeAutomationFrame = { title, subtitle, back, actions, pinned, body ->
    NativeManagementPage(
        title, subtitle, back,
        modifier = Modifier.testTag(if (title == "运行详情") "workflowDetailPage" else "workflowPage"),
        actions = actions, pinnedContent = pinned, content = body,
    )
}

@Composable
internal fun NativeWorkflows(
    vm: NativeViewModel,
    onClose: () -> Unit,
    // 从项目列表的「工作流运行中」点进来时带着目标：直接落到那条运行。
    focusWorkflowId: String = "",
    focusRunId: String = "",
    onOpenStudioWorkflow: ((String) -> Unit)? = null,
    // 核验并转入后的参与者原生会话：NativeScreen 负责 openThread 并关管理页遮罩。
    onOpenThread: ((ThreadRecord) -> Unit)? = null,
    frame: NativeAutomationFrame = workflowPageFrame,
) {
    val active = LocalManagementPageActive.current
    // 连接状态是 Compose 状态，读它才会在连上时重组；vm.client 本身是普通
    // 字段，从「未连接」到连上不会触发重组，页面会一直停在加载态。
    val connected = vm.state.connected
    val client = vm.client
    val studioAvailable = "local-console-management" in vm.state.capabilities
    // 工作流编排是 ZCode 原生运行记录之外的第二块能力：新版网关没有对应
    // 路由时只收起编排区，原生列表照旧可用。空白表示「还没选过」，跟随
    // 能力位；点过标签后固定住，不再被 health 的到达时机改掉。
    var chosenTab by rememberSaveable { mutableStateOf("") }
    val shownTab = chosenTab.ifBlank { if (studioAvailable) "studio" else "native" }
    // 「新建」由页面工具栏触发，交给编排区自己的状态机处理，避免编排区
    // 的草稿被重建；+1 只是信号，编排区记得上一次响应过的值。
    var studioNewRequest by remember { mutableIntStateOf(0) }
    // 编排区当前落在哪一层（list/create/detail）：决定标题、返回和高亮动作。
    // 编排区自己持有选择与创作状态，这里只收模式信号，不复制它的草稿。
    var studioMode by rememberSaveable { mutableStateOf("list") }
    var studioRefreshRequest by remember { mutableIntStateOf(0) }
    var studioExitRequest by remember { mutableIntStateOf(0) }
    var runs by remember(client) { mutableStateOf(emptyList<WorkflowRun>()) }
    var openId by rememberSaveable { mutableStateOf<String?>(null) }
    var detail by remember(client) { mutableStateOf<WorkflowDetail?>(null) }
    var listError by remember(client) { mutableStateOf("") }
    var detailError by remember(client) { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var detailLoading by remember { mutableStateOf(false) }
    var listRevision by remember { mutableIntStateOf(0) }
    var detailRevision by remember { mutableIntStateOf(0) }
    // 列表请求与详情写入共用 runs；请求期间详情写过的 id 不能被迟到的列表快照覆盖。
    val runWrites = remember(client) { WorkflowRunStamps() }
    val owner = LocalLifecycleOwner.current
    var foreground by remember(owner) {
        mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
    }
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, _ ->
            foreground = owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    val closeDetail = { openId = null; detail = null; detailError = ""; detailLoading = false }

    LaunchedEffect(client, connected, listRevision, active, shownTab) {
        if (!active || shownTab != "native") return@LaunchedEffect
        loading = true
        listError = ""
        // 断开时不发请求，也不清掉屏上的旧数据。
        if (!connected) {
            loading = false
            return@LaunchedEffect
        }
        // 请求发出时的写票号：之后详情落地的状态比本次列表快照新。
        val stamps = runWrites.snapshot()
        val result = withContext(Dispatchers.IO) {
            try {
                val json = client?.nativeJson("GET", "/api/workflows?limit=40") ?: error("未连接电脑")
                Result.success(json.optJSONArray("runs").objects().map { it.workflowRun() })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                Result.failure(failure)
            }
        }
        // 详情读写在本次列表请求期间落地时，以详情结果为准；顺序和成员仍按列表。
        result.onSuccess { fetched ->
            val current = runs
            runs = fetched.map { stale ->
                current.firstOrNull { it.id == stale.id && runWrites.writtenAfter(stale.id, stamps) } ?: stale
            }
        }.onFailure {
            // 列表刷新失败保留旧数据，只显示错误行。
            listError = it.message ?: "读取工作流失败"
        }
        loading = false
    }

    LaunchedEffect(client, connected, openId, detailRevision, active, foreground) {
        val id = openId ?: return@LaunchedEffect
        if (!active || !foreground || !connected) return@LaunchedEffect
        detailLoading = true
        detailError = ""
        try {
            // runCatching would swallow CancellationException, which is exactly
            // the signal that must end this loop when the page closes.
            val first = try {
                withContext(Dispatchers.IO) {
                    val encoded = java.net.URLEncoder.encode(id, "UTF-8")
                    (client?.nativeJson("GET", "/api/workflows/$encoded") ?: error("未连接电脑")).workflowDetail()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                // 读失败保留上一次数据；只把错误写出来，列表和阶段展开保持原样。
                detailError = failure.message ?: "读取运行详情失败"
                return@LaunchedEffect
            }
            detail = first
            // 首次详情也可能已经终态：列表里同 id 的条目要一起换成详情状态，
            // 否则返回列表会一直显示打开前的「运行中」。
            runWrites.write(first.run.id)
            runs = runs.map { if (it.id == first.run.id) first.run else it }
            detailLoading = false
            // 这条运行仍在进行时，温和地串行续读；进入终态、离开页面或切到后台
            // 都会结束循环，不需要额外的停止标志。
            var current = first
            var failures = 0
            while (workflowActive(current.run.status) && foreground && openId == id) {
                delay(WORKFLOW_DETAIL_POLL_MS)
                val next = try {
                    withContext(Dispatchers.IO) {
                        val encoded = java.net.URLEncoder.encode(id, "UTF-8")
                        (client?.nativeJson("GET", "/api/workflows/$encoded") ?: error("未连接电脑")).workflowDetail()
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    // 单次失败不打扰页面；连续失败到上限才停下，并复用详情读错误与重试入口。
                    if (++failures >= WORKFLOW_DETAIL_POLL_FAILURES) {
                        detailError = failure.message?.takeIf(String::isNotBlank) ?: "读取运行详情失败"
                        break
                    }
                    continue
                }
                failures = 0
                current = next
                detail = next
                detailError = ""
                runWrites.write(next.run.id)
                runs = runs.map { if (it.id == next.run.id) next.run else it }
            }
        } finally {
            detailLoading = false
        }
    }

    val listState = androidx.compose.foundation.lazy.rememberLazyListState()
    if (openId == null) {
        val studioCreating = shownTab == "studio" && studioMode == "create"
        frame(if (studioCreating) "新建工作流" else "工作流", "", {
            // 创作页与详情页的返回先退回编排列表；只有列表层才关掉整页。
            if (shownTab == "studio" && studioMode != "list") studioExitRequest++ else onClose()
        }, {
            // 标题栏只放当前层的关键动作：列表层新建/刷新，创作与详情层不放。
            if (shownTab == "studio") {
                if (studioMode == "list") {
                    ChromeButton(R.drawable.ic_lucide_rotate_cw, "刷新", { studioRefreshRequest++ }, enabled = connected)
                    ChromeButton(R.drawable.ic_lucide_plus, "新建", { studioNewRequest++ }, enabled = connected)
                }
            } else {
                ChromeButton(R.drawable.ic_lucide_rotate_cw, "刷新", { listRevision++ }, enabled = !loading)
            }
        }, {
            // 上层已有定时任务/工作流页签，这里只留一行紧凑筛选，
            // 不再重复一整条 DashboardTabs。
            if (studioAvailable) WorkflowSegmentFilter(shownTab) { chosenTab = it }
        }) {
            if (shownTab == "studio") {
                NativeWorkflowStudio(
                    vm, connected, active, foreground, studioNewRequest,
                    focusWorkflowId = focusWorkflowId, focusRunId = focusRunId,
                    onOpenWorkflow = onOpenStudioWorkflow,
                    refreshRequest = studioRefreshRequest,
                    exitRequest = studioExitRequest,
                    onRequestCreate = { studioNewRequest++ },
                    onModeChange = { studioMode = it },
                    onOpenThread = onOpenThread,
                ) {
                    chosenTab = "native"
                }
            } else {
                NativeBackdropScrollMotion { 31 * listState.firstVisibleItemIndex + listState.firstVisibleItemScrollOffset }
                LazyColumn(
                    Modifier.weight(1f).fillMaxWidth(),
                    state = listState,
                    contentPadding = nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp)),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (listError.isNotBlank()) item { WorkflowNotice(listError, retry = { listRevision++ }) }
                    if (loading && runs.isEmpty()) item { WorkflowLoading() }
                    if (!loading && listError.isBlank() && runs.isEmpty()) item {
                        WorkflowNotice(if (connected) "暂无工作流运行" else "连接电脑后查看工作流运行")
                    }
                    // 单列紧凑列表懒加载逐行渲染，轻分隔线代替逐行大卡片；
                    // 排序仍为进行中在前、其余按服务端顺序（stable 排序保持组内顺序），
                    // 不再叠「进行中/运行记录」次级标题。
                    val ordered = runs.sortedByDescending { workflowActive(it.status) }
                    itemsIndexed(ordered, key = { _, run -> run.id }) { index, run ->
                        Column {
                            if (index > 0) Divider(
                                Modifier.padding(start = 14.dp),
                                color = MaterialTheme.colors.onSurface.copy(alpha = .065f),
                                thickness = .5.dp,
                            )
                            WorkflowRunRow(run) { openId = run.id }
                        }
                    }
                }
            }
        }
    } else {
        val selected = detail?.takeIf { it.run.id == openId }
        frame("运行详情", "", closeDetail, {
            ChromeButton(R.drawable.ic_lucide_rotate_cw, "刷新详情", { detailRevision++ }, enabled = !detailLoading)
        }, {}) {
            if (selected != null) WorkflowDetailList(vm, selected, detailError, retry = { detailRevision++ })
            else NativeSettingsBody {
                if (detailError.isNotBlank()) WorkflowNotice(detailError, retry = { detailRevision++ })
                else WorkflowLoading()
            }
        }
    }
}

private const val WORKFLOW_DETAIL_POLL_MS = 4000L

/** 连续这么多次续读失败后停下并显示读错误，避免详情无限冻结在「运行中」。 */
private const val WORKFLOW_DETAIL_POLL_FAILURES = 5

/** pinned 里的一行紧凑筛选：只切换「全部工作流 / 运行记录」，不占第二行页签。 */
@Composable
private fun WorkflowSegmentFilter(selected: String, onSelect: (String) -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        WorkflowSegment("全部工作流", selected == "studio", "workflowFilterStudio") { onSelect("studio") }
        WorkflowSegment("运行记录", selected == "native", "workflowFilterNative") { onSelect("native") }
    }
}

@Composable
private fun WorkflowSegment(label: String, active: Boolean, tag: String, onClick: () -> Unit) {
    Text(
        label,
        Modifier.clip(Radius.Chip)
            .background(if (active) NativeAccent.copy(alpha = .12f) else Color.Transparent)
            .nativeSettingsRowClick(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp)
            .testTag(tag)
            .semantics { selected = active },
        fontSize = 13.sp, lineHeight = 18.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
        color = if (active) NativeAccent else NativeMuted,
        maxLines = 1, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun WorkflowRunRow(run: WorkflowRun, open: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().nativeSettingsRowClick(onClick = open).testTag("workflow-run")
            .heightIn(min = 60.dp).padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(run.name, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, maxLines = 2,
                overflow = TextOverflow.Ellipsis)
            WorkflowRunMeta(run)
        }
        WorkflowStatus(run.status)
        ModernIcon(R.drawable.ic_lucide_chevron_right, modifier = Modifier.size(14.dp), tint = NativeMuted)
    }
}

@Composable
private fun WorkflowRunMeta(run: WorkflowRun) {
    val metrics = buildList {
        if (run.createdAt > 0) add(workflowDate(run.createdAt))
        if (run.total > 0) add("${run.done}/${run.total} 步")
        if (run.tokens > 0) add("${workflowTokens(run.tokens)} Token")
    }
    if (metrics.isNotEmpty()) Text(metrics.joinToString(" · "), fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted)
}

@Composable
private fun WorkflowStatus(status: String) {
    val color = workflowStatusColor(status)
    Text(workflowStatusLabel(status), Modifier.clip(Radius.Control).background(color.copy(alpha = .10f))
        .padding(horizontal = 7.dp, vertical = 3.dp), color = color, fontSize = 11.sp,
        fontWeight = FontWeight.Medium)
}

@Composable
private fun ColumnScope.WorkflowDetailList(vm: NativeViewModel, detail: WorkflowDetail, error: String, retry: () -> Unit) {
    val groups = remember(detail.steps, detail.phases) {
        val byPhase = detail.steps.groupBy { it.phase }
        val named = (detail.phases + byPhase.keys.filter(String::isNotBlank)).distinct()
        (named + listOfNotNull("".takeIf { it in byPhase })).map { it to byPhase[it].orEmpty() }
    }
    // 阶段名是稳定键：同一条 run 刷新后阶段顺序或数量变化时，用户手动展开的
    // 阶段仍然按名字保留，而不是被重新算出的默认值覆盖。用 JSON 字符串存，
    // 是因为 Set 不能直接进 rememberSaveable 的 Bundle；空串表示用户还没动过。
    val attentionPhases = remember(detail.run.id, detail.steps) {
        groups.filter { (_, steps) -> steps.any { workflowStepActive(it.status) || workflowStepAttention(it.status) } }
            .map { (phase, _) -> phase }
    }
    val defaultOpenPhases = remember(attentionPhases, groups) {
        if (attentionPhases.isNotEmpty()) attentionPhases.toSet()
        else setOfNotNull(groups.firstOrNull()?.first)
    }
    var expandedJson by rememberSaveable(detail.run.id) { mutableStateOf("") }
    val openPhases: Set<String> = remember(expandedJson, defaultOpenPhases) {
        if (expandedJson.isBlank()) defaultOpenPhases else {
            val saved = runCatching { JSONArray(expandedJson) }.getOrNull()
            (0 until (saved?.length() ?: 0)).mapNotNull { saved?.optString(it)?.takeIf(String::isNotBlank) }.toSet()
        }
    }
    var selectedNode by rememberSaveable(detail.run.id) { mutableStateOf<String?>(null) }
    val listState = rememberNativeManagementListState()
    LazyColumn(
        Modifier.weight(1f).fillMaxWidth().testTag("workflowDetail"),
        state = listState,
        contentPadding = nativeManagementPadding(PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp)),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            NativeSettingsGroup {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    WorkflowStatus(detail.run.status)
                    Text(detail.run.name, fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold)
                    WorkflowRunMeta(detail.run)
                    if (detail.run.total > 0) LinearProgressIndicator(
                        progress = (detail.run.done.toFloat() / detail.run.total).coerceIn(0f, 1f),
                        modifier = Modifier.fillMaxWidth().clip(Radius.Button), color = workflowStatusColor(detail.run.status),
                        backgroundColor = NativeWash,
                    )
                    // 谁在做什么：当前步骤与它自己的模型，直接跟在进度后面，
                    // 不用展开阶段才能知道运行停在哪。
                    detail.steps.firstOrNull { workflowStepActive(it.status) }?.let { step ->
                        Text(
                            (if (step.status == "waiting_approval") "等待审批：" else "正在执行：") +
                                step.title.ifBlank { step.id } + step.actor.takeIf(String::isNotBlank)?.let { " · " + it }.orEmpty(),
                            fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted,
                        )
                    }
                    // 失败原因放在首屏：阶段和步骤默认折叠时也必须看得见。
                    if (detail.error.isNotBlank()) Text(
                        detail.error, fontSize = 12.sp, lineHeight = 17.sp, color = MaterialTheme.colors.error,
                    )
                    detail.steps.firstOrNull { workflowStepAttention(it.status) && it.error.isNotBlank() }?.let { step ->
                        Text(
                            step.title.ifBlank { step.id } + "：" + step.error,
                            fontSize = 12.sp, lineHeight = 17.sp, color = MaterialTheme.colors.error,
                        )
                    }
                }
            }
        }
        if (error.isNotBlank()) item { WorkflowNotice(error, retry) }
        if (detail.error.isNotBlank()) item { WorkflowNotice(detail.error, isError = true) }
        if (groups.isNotEmpty()) item { SettingsSectionLabel("执行图") }
        groups.forEachIndexed { index, (phase, steps) ->
            val label = phase.ifBlank { if (detail.phases.isEmpty()) "步骤记录" else "未归入阶段" }
            val open = phase in openPhases
            item(key = "phase:$phase") {
                WorkflowPhaseRow(label, steps, index < groups.lastIndex && phase.isNotBlank(), open) {
                    val current = openPhases.toMutableSet()
                    if (open) current.remove(phase) else current.add(phase)
                    expandedJson = JSONArray(current.toList()).toString()
                }
            }
            if (open) items(steps, key = { "node:${it.id}" }) { step ->
                WorkflowNodeRow(step, selectedNode == step.id) {
                    selectedNode = if (selectedNode == step.id) null else step.id
                }
            }
        }
        detail.report.filter { it.second.isNotEmpty() }.forEach { (title, lines) ->
            item(key = "report:$title") {
                NativeSettingsSection(title, Modifier.padding(top = 8.dp)) {
                    NativeSettingsGroup {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                            lines.forEach { NativeRichText(vm, it) }
                        }
                    }
                }
            }
        }
        if (detail.actors.isNotEmpty()) item {
            NativeSettingsSection("参与的子代理", Modifier.padding(top = 8.dp)) {
                NativeSettingsGroup {
                    detail.actors.forEachIndexed { index, (name, model) ->
                        if (index > 0) Divider(Modifier.padding(horizontal = 14.dp), color = NativeWash)
                        Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp)) {
                            Text(name.ifBlank { "子代理" }, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            if (model.isNotBlank()) Text(model.substringAfterLast('/'), fontSize = 12.sp, color = NativeMuted)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkflowPhaseRow(title: String, steps: List<WorkflowStep>, linked: Boolean, expanded: Boolean, toggle: () -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.width(18.dp).height(54.dp), contentAlignment = Alignment.Center) {
            if (linked) Box(Modifier.align(Alignment.BottomCenter).width(2.dp).height(23.dp).background(NativeAccent.copy(alpha = .25f)))
            Box(Modifier.size(10.dp).clip(CircleShape).background(NativeAccent))
        }
        NativeSettingsGroup(Modifier.weight(1f)) {
            Row(Modifier.fillMaxWidth().nativeSettingsRowClick(enabled = steps.isNotEmpty(), onClick = toggle)
                .heightIn(min = 54.dp).padding(horizontal = 12.dp, vertical = 9.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), fontSize = 14.sp, lineHeight = 19.sp, fontWeight = FontWeight.SemiBold)
                if (steps.isNotEmpty()) {
                    Text("${steps.count { workflowComplete(it.status) }}/${steps.size}", fontSize = 12.sp, color = NativeMuted)
                    ModernIcon(if (expanded) R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,
                        modifier = Modifier.size(15.dp), tint = NativeMuted)
                }
            }
        }
    }
}

@Composable
private fun WorkflowNodeRow(step: WorkflowStep, selected: Boolean, toggle: () -> Unit) {
    val showsDetail = step.error.isNotBlank() || step.tokens > 0
    NativeSettingsGroup(Modifier.padding(start = 28.dp)) {
        Row(Modifier.fillMaxWidth().then(if (showsDetail) Modifier.nativeSettingsRowClick(onClick = toggle) else Modifier)
            .heightIn(min = 48.dp).padding(horizontal = 11.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(7.dp).clip(Radius.Control).background(workflowStatusColor(step.status)))
            Column(Modifier.weight(1f)) {
                Text(step.title, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
                if (step.actor.isNotBlank()) Text(step.actor, fontSize = 12.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            WorkflowStatus(step.status)
            if (showsDetail) ModernIcon(if (selected) R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,
                modifier = Modifier.size(13.dp), tint = NativeMuted)
        }
        if (selected) Column(Modifier.padding(start = 26.dp, end = 12.dp, bottom = 10.dp)) {
            if (step.tokens > 0) Text("${workflowTokens(step.tokens)} Token", fontSize = 12.sp, color = NativeMuted)
            if (step.error.isNotBlank()) Text(step.error, fontSize = 12.sp, color = MaterialTheme.colors.error)
        }
    }
}

@Composable
internal fun WorkflowNotice(text: String, retry: (() -> Unit)? = null, isError: Boolean = retry != null) {
    NativeSettingsGroup {
        Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(text, Modifier.weight(1f), color = if (isError) MaterialTheme.colors.error else NativeMuted,
                fontSize = 14.sp, lineHeight = 20.sp)
            if (retry != null) TextButton(onClick = retry) { Text("重试") }
        }
    }
}

@Composable
internal fun WorkflowLoading() {
    Box(Modifier.fillMaxWidth().padding(18.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
    }
}
