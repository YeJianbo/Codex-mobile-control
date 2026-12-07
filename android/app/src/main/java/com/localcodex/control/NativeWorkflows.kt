package com.localcodex.control

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** One dynamic-workflow run, as listed by GET /api/workflows. */
data class NativeWorkflowRun(
    val id: String,
    val name: String,
    val status: String,
    val spentTokens: Long,
    val createdAt: Long?,
    val updatedAt: Long?,
    val stepsDone: Int,
    val stepsTotal: Int,
    val maxConcurrency: Int?,
    val conclusion: String,
    val error: String,
)

/** One subagent that took part, with the model it actually ran on. */
data class NativeWorkflowActor(
    val name: String,
    val model: String,
    val tokens: Long,
)

/** One step the run executed. */
data class NativeWorkflowStep(
    val ordinal: Int,
    val kind: String,
    val status: String,
    val tokens: Long,
    val error: String,
)

/** The full detail view for one run. */
data class NativeWorkflowDetail(
    val id: String,
    val name: String,
    val status: String,
    val spentTokens: Long,
    val stepsDone: Int,
    val stepsTotal: Int,
    val conclusion: String,
    val error: String,
    val findings: List<String>,
    val verified: List<String>,
    val notCovered: List<String>,
    val actors: List<NativeWorkflowActor>,
    val steps: List<NativeWorkflowStep>,
)

private fun JSONObject.optStringOr(default: String = ""): String {
    val value = optString("", "")
    return if (value.isBlank() || value == "null") default else value
}

private fun runFromJson(row: JSONObject): NativeWorkflowRun {
    val steps = row.optJSONObject("steps")
    return NativeWorkflowRun(
        id = row.optString("id", ""),
        name = row.optStringOr("未命名工作流"),
        status = row.optString("status", "unknown"),
        spentTokens = row.optLong("spentTokens", 0L),
        createdAt = row.optLong("createdAt", 0L).takeIf { it > 0 },
        updatedAt = row.optLong("updatedAt", 0L).takeIf { it > 0 },
        stepsDone = steps?.optInt("done", 0) ?: 0,
        stepsTotal = steps?.optInt("total", 0) ?: 0,
        maxConcurrency = row.optInt("maxConcurrency", 0).takeIf { it > 0 },
        conclusion = row.optStringOr(),
        error = row.optStringOr(),
    )
}

private fun stringList(array: JSONArray?): List<String> {
    if (array == null) return emptyList()
    return (0 until array.length()).mapNotNull { index ->
        when (val item = array.opt(index)) {
            is String -> item.takeIf { it.isNotBlank() }
            is JSONObject -> item.optStringOr().takeIf { it.isNotBlank() }
            else -> null
        }
    }
}

private fun detailFromJson(body: JSONObject): NativeWorkflowDetail {
    val progress = body.optJSONObject("progress")
    val actorsJson = body.optJSONArray("actors")
    val stepsJson = body.optJSONArray("nodes")

    val actors = (0 until (actorsJson?.length() ?: 0)).mapNotNull { index ->
        actorsJson?.optJSONObject(index)?.let { row ->
            NativeWorkflowActor(
                name = row.optStringOr("子代理"),
                model = row.optStringOr("未指定"),
                tokens = row.optLong("tokens", 0L),
            )
        }
    }
    val steps = (0 until (stepsJson?.length() ?: 0)).mapNotNull { index ->
        stepsJson?.optJSONObject(index)?.let { row ->
            NativeWorkflowStep(
                ordinal = row.optInt("ordinal", index + 1),
                kind = row.optString("kind", "step"),
                status = row.optString("status", "unknown"),
                tokens = row.optLong("tokens", 0L),
                error = row.optStringOr(),
            )
        }
    }

    return NativeWorkflowDetail(
        id = body.optString("id", ""),
        name = body.optStringOr("未命名工作流"),
        status = body.optString("status", "unknown"),
        spentTokens = body.optLong("spentTokens", 0L),
        stepsDone = progress?.optInt("done", 0) ?: 0,
        stepsTotal = progress?.optInt("total", 0) ?: 0,
        conclusion = body.optStringOr(),
        error = body.optStringOr(),
        findings = stringList(body.optJSONArray("findings")),
        verified = stringList(body.optJSONArray("verified")),
        notCovered = stringList(body.optJSONArray("notCovered")),
        actors = actors,
        steps = steps,
    )
}

/** Chinese label for a run or step status. */
internal fun workflowStatusLabel(status: String): String = when (status.lowercase()) {
    "running" -> "运行中"
    "completed" -> "已完成"
    "errored", "failed" -> "失败"
    "stopped", "cancelled" -> "已停止"
    "pending" -> "等待中"
    else -> "未知"
}

internal fun workflowStatusColor(status: String): androidx.compose.ui.graphics.Color = when (status.lowercase()) {
    "running" -> androidx.compose.ui.graphics.Color(0xFF2E7D5B)
    "completed" -> androidx.compose.ui.graphics.Color(0xFF4A7C59)
    "errored", "failed" -> androidx.compose.ui.graphics.Color(0xFFB3453C)
    "stopped", "cancelled" -> androidx.compose.ui.graphics.Color(0xFF8A7A3E)
    else -> androidx.compose.ui.graphics.Color(0xFF6B6F68)
}

/** Compact token count: 1.7M / 172k / 940. */
internal fun workflowTokens(value: Long): String = when {
    value >= 1_000_000 -> String.format("%.1fM", value / 1_000_000.0)
    value >= 1_000 -> "${value / 1_000}k"
    else -> value.toString()
}

/**
 * Workflows list plus detail. The screen reads only the console API; the
 * database is never touched from the phone.
 */
@Composable
internal fun NativeWorkflows(vm: NativeViewModel, onClose: () -> Unit) {
    var runs by remember { mutableStateOf<List<NativeWorkflowRun>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }
    var openId by remember { mutableStateOf<String?>(null) }
    var detail by remember { mutableStateOf<NativeWorkflowDetail?>(null) }
    var detailLoading by remember { mutableStateOf(false) }
    var reloadToken by remember { mutableStateOf(0) }

    LaunchedEffect(reloadToken) {
        loading = true
        error = ""
        val result = withContext(Dispatchers.IO) {
            runCatching { vm.client?.nativeJson("GET", "/api/workflows?limit=40") ?: error("未连接电脑") }
        }
        result.fold(
            onSuccess = { body ->
                val rows = body.optJSONArray("runs")
                runs = (0 until (rows?.length() ?: 0)).mapNotNull { index ->
                    rows?.optJSONObject(index)?.let { runFromJson(it) }
                }
            },
            onFailure = { error = it.message ?: "读取工作流失败" },
        )
        loading = false
    }

    LaunchedEffect(openId) {
        val id = openId ?: run {
            detail = null
            return@LaunchedEffect
        }
        detailLoading = true
        val result = withContext(Dispatchers.IO) {
            runCatching { vm.client?.nativeJson("GET", "/api/workflows/${java.net.URLEncoder.encode(id, "UTF-8")}") ?: error("未连接电脑") }
        }
        result.fold(
            onSuccess = { detail = detailFromJson(it) },
            onFailure = { error = it.message ?: "读取工作流详情失败" },
        )
        detailLoading = false
    }

    BackHandler(enabled = openId != null) { openId = null }
    BackHandler(enabled = openId == null) { onClose() }

    val current = detail
    if (openId == null || current == null) {
        WorkflowList(
            runs = runs,
            loading = loading && openId == null,
            error = error,
            onRefresh = { reloadToken++ },
            onOpen = { openId = it },
        )
    } else {
        WorkflowDetailView(
            detail = current,
            onBack = { openId = null },
        )
    }
}

@Composable
private fun WorkflowList(
    runs: List<NativeWorkflowRun>,
    loading: Boolean,
    error: String,
    onRefresh: () -> Unit,
    onOpen: (String) -> Unit,
) {
    val listState = rememberLazyListState()
    Column(Modifier.fillMaxSize().background(MaterialTheme.colors.background)) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("工作流", fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    if (runs.isEmpty()) "夜间优化与自动化任务的执行记录" else "${runs.size} 次运行",
                    fontSize = 13.sp,
                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.6f),
                )
            }
            TextButton(onClick = onRefresh, enabled = !loading) {
                Text(if (loading) "刷新中…" else "刷新", fontSize = 13.sp)
            }
        }
        when {
            error.isNotBlank() -> Box(Modifier.fillMaxSize().padding(24.dp), Alignment.TopCenter) {
                Text(error, color = MaterialTheme.colors.error, fontSize = 14.sp)
            }
            loading && runs.isEmpty() -> Box(Modifier.fillMaxSize(), Alignment.Center) {
                CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp)
            }
            runs.isEmpty() -> Box(Modifier.fillMaxSize(), Alignment.Center) {
                Text(
                    "还没有工作流运行记录",
                    fontSize = 14.sp,
                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.55f),
                )
            }
            else -> LazyColumn(modifier = Modifier.fillMaxSize(), state = listState) {
                items(items = runs, key = { it.id }) { run ->
                    WorkflowRunCard(run) { onOpen(run.id) }
                }
                item { Spacer(Modifier.height(24.dp)) }
            }
        }
    }
}

@Composable
private fun WorkflowRunCard(run: NativeWorkflowRun, onClick: () -> Unit) {
    Card(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 5.dp)
            .clickable(onClick = onClick)
            .testTag("workflow-run"),
        shape = RoundedCornerShape(12.dp),
        elevation = 0.dp,
        backgroundColor = MaterialTheme.colors.surface,
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    run.name,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    workflowStatusLabel(run.status),
                    fontSize = 12.sp,
                    color = workflowStatusColor(run.status),
                    fontWeight = FontWeight.Medium,
                )
            }
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "步骤 ${run.stepsDone}/${run.stepsTotal}",
                    fontSize = 12.5.sp,
                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.65f),
                )
                Text(" · ", fontSize = 12.5.sp, color = MaterialTheme.colors.onSurface.copy(alpha = 0.3f))
                Text(
                    workflowTokens(run.spentTokens) + " tokens",
                    fontSize = 12.5.sp,
                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.65f),
                )
                run.maxConcurrency?.let {
                    Text(" · 并发 $it", fontSize = 12.5.sp, color = MaterialTheme.colors.onSurface.copy(alpha = 0.65f))
                }
            }
            when {
                run.error.isNotBlank() -> {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        run.error,
                        fontSize = 12.5.sp,
                        color = MaterialTheme.colors.error,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                run.conclusion.isNotBlank() -> {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        run.conclusion,
                        fontSize = 12.5.sp,
                        color = MaterialTheme.colors.onSurface.copy(alpha = 0.72f),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun WorkflowDetailView(detail: NativeWorkflowDetail, onBack: () -> Unit) {
    Column(Modifier.fillMaxSize().background(MaterialTheme.colors.background)) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onBack) { Text("返回", fontSize = 13.sp) }
            Column(Modifier.weight(1f)) {
                Text(
                    detail.name,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${workflowStatusLabel(detail.status)} · 步骤 ${detail.stepsDone}/${detail.stepsTotal} · ${workflowTokens(detail.spentTokens)} tokens",
                    fontSize = 12.5.sp,
                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.6f),
                )
            }
        }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
            if (detail.conclusion.isNotBlank()) {
                item {
                    WorkflowSection("结论") {
                        Text(detail.conclusion, fontSize = 13.5.sp, lineHeight = 20.sp)
                    }
                }
            }
            if (detail.error.isNotBlank()) {
                item {
                    WorkflowSection("错误") {
                        Text(detail.error, fontSize = 13.5.sp, color = MaterialTheme.colors.error)
                    }
                }
            }
            if (detail.findings.isNotEmpty()) {
                item {
                    WorkflowSection("发现的问题（${detail.findings.size}）") {
                        detail.findings.forEach { line ->
                            Text("· $line", fontSize = 13.sp, lineHeight = 19.sp, modifier = Modifier.padding(vertical = 2.dp))
                        }
                    }
                }
            }
            if (detail.verified.isNotEmpty()) {
                item {
                    WorkflowSection("已验证") {
                        detail.verified.forEach { line ->
                            Text("✓ $line", fontSize = 12.5.sp, lineHeight = 18.sp, modifier = Modifier.padding(vertical = 1.dp))
                        }
                    }
                }
            }
            if (detail.notCovered.isNotEmpty()) {
                item {
                    WorkflowSection("未覆盖") {
                        detail.notCovered.forEach { line ->
                            Text("— $line", fontSize = 12.5.sp, lineHeight = 18.sp, color = MaterialTheme.colors.onSurface.copy(alpha = 0.6f), modifier = Modifier.padding(vertical = 1.dp))
                        }
                    }
                }
            }
            if (detail.actors.isNotEmpty()) {
                item {
                    WorkflowSection("子代理（${detail.actors.size}）") {
                        detail.actors.forEach { actor ->
                            Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(actor.name, fontSize = 13.sp, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(
                                    "${actor.model.substringAfterLast('/')} · ${workflowTokens(actor.tokens)}",
                                    fontSize = 11.5.sp,
                                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.55f),
                                )
                            }
                        }
                    }
                }
            }
            if (detail.steps.isNotEmpty()) {
                item {
                    WorkflowSection("步骤（${detail.stepsDone}/${detail.stepsTotal}）") {
                        detail.steps.take(40).forEach { step ->
                            Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "#${step.ordinal}",
                                    fontSize = 11.5.sp,
                                    fontFamily = FontFamily.Monospace,
                                    color = MaterialTheme.colors.onSurface.copy(alpha = 0.45f),
                                    modifier = Modifier.width(34.dp),
                                )
                                Text(
                                    step.kind,
                                    fontSize = 12.5.sp,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    workflowStatusLabel(step.status),
                                    fontSize = 11.5.sp,
                                    color = workflowStatusColor(step.status),
                                )
                            }
                        }
                    }
                }
            }
            item { Spacer(Modifier.height(28.dp)) }
        }
    }
}

@Composable
private fun WorkflowSection(title: String, body: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 6.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colors.surface)
            .padding(14.dp),
    ) {
        Text(
            title,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.colors.onSurface.copy(alpha = 0.55f),
        )
        Spacer(Modifier.height(7.dp))
        body()
    }
}
