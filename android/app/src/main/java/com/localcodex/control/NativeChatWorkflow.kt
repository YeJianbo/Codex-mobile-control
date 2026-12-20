package com.localcodex.control

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.IconButton
import androidx.compose.material.MaterialTheme
import androidx.compose.material.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

/**
 * 来源会话只保留运行入口。执行和历史属于独立的工作流。
 */
internal data class NativeChatWorkflowNode(
    val nodeId: String,
    val title: String,
    val model: String,
    val status: String,
)

internal data class NativeChatWorkflow(
    val id: String,
    val title: String,
    val runId: String,
    val status: String,
    val nodes: List<NativeChatWorkflowNode>,
) {
    /** 服务端按步骤顺序返回；这里只做投影，不重排、不补步骤。 */
    val activeNodeId: String
        get() = nodes.firstOrNull { it.status == "running" || it.status == "waiting_approval" }?.nodeId.orEmpty()
}

internal const val NATIVE_THREAD_ACTIVITY_PATH = "/api/console-management/workflow-studio/thread-activity"
internal const val NATIVE_THREAD_ACTIVITY_CAPABILITY = "workflow-thread-activity"

/** 有在跑的工作流才跟进得快一些；静止时低频重读，没有次数上限。 */
internal const val NATIVE_THREAD_ACTIVITY_POLL_MS = 12_000L
internal const val NATIVE_THREAD_ACTIVITY_IDLE_POLL_MS = 45_000L

private const val NATIVE_CHAT_WORKFLOW_LIMIT = 3

/** 只有这些状态会推动下一轮更早重读；其余状态按空闲节奏走。 */
private val nativeChatWorkflowActiveStates = setOf("running", "waiting_approval", "uncertain")
private val nativeChatWorkflowKnownStates =
    setOf("ready", "running", "waiting_approval", "completed", "failed", "stopped", "uncertain")

internal fun nativeChatWorkflowActive(status: String): Boolean = status in nativeChatWorkflowActiveStates

internal fun nativeChatWorkflowStatus(raw: String): String {
    val value = raw.trim().takeUnless { it == "null" }.orEmpty()
    return if (value in nativeChatWorkflowKnownStates) value else "ready"
}

/** 保留原始标题，由实际控件按宽度折叠。 */
internal fun nativeChatWorkflowTitle(raw: String): String {
    return raw.lineSequence().firstOrNull { it.isNotBlank() }?.trim()?.takeUnless { it == "null" } ?: "工作流"
}

internal fun nativeChatWorkflowLabel(status: String): String = when (status) {
    "running" -> "工作流运行中"
    "waiting_approval" -> "等待审批"
    "completed" -> "已完成"
    "failed" -> "失败"
    "stopped" -> "已停止"
    "uncertain" -> "状态待确认"
    else -> "就绪"
}

internal fun nativeChatWorkflowNodeLabel(status: String): String = when (status) {
    "running" -> "执行中"
    "waiting_approval" -> "等待审批"
    "completed" -> "已完成"
    "failed" -> "失败"
    "stopped" -> "已停止"
    "pending" -> "待执行"
    "skipped" -> "未执行"
    "uncertain" -> "状态待确认"
    else -> "待执行"
}

/** 模型标签沿用会话里的 harness 叫法，避免同一模型在两处显示不同名字。 */
internal fun nativeChatWorkflowModel(model: String): String {
    val trimmed = model.trim().takeUnless { it == "null" }.orEmpty()
    if (trimmed.isBlank()) return ""
    val harness = trimmed.substringBefore("::", "")
    val name = nativeCompactModelName(trimmed.substringAfter("::", trimmed).substringAfterLast('/'), harness)
    if (name.isBlank()) return ""
    return if (harness.isBlank() || harness == "codex") name else nativeAgentName(harness) + " · " + name
}

/** 卡片底部一行：当前步骤，或已完成的步数。 */
internal fun nativeChatWorkflowProgress(workflow: NativeChatWorkflow): String {
    val nodes = workflow.nodes
    if (nodes.isEmpty()) return ""
    val live = nodes.filter { it.status == "running" || it.status == "waiting_approval" }
    if (live.size > 1) return "${live.size} 步并行执行"
    val active = live.firstOrNull()
    if (active != null) {
        val ordinal = nodes.indexOf(active) + 1
        return "$ordinal/${nodes.size} · " + active.title.ifBlank { "步骤" }
    }
    val done = nodes.count { it.status == "completed" }
    return "$done/${nodes.size} 步"
}

internal fun nativeChatWorkflows(json: JSONObject): List<NativeChatWorkflow> {
    val rows = json.optJSONArray("workflows") ?: return emptyList()
    return (0 until rows.length()).mapNotNull { index ->
        val row = rows.optJSONObject(index) ?: return@mapNotNull null
        val id = row.optString("id").trim().takeUnless { it == "null" }.orEmpty()
        if (id.isBlank()) return@mapNotNull null
        val nodes = row.optJSONArray("nodes")
        NativeChatWorkflow(
            id = id,
            title = nativeChatWorkflowTitle(row.optString("title")),
            runId = row.optString("runId").trim().takeUnless { it == "null" }.orEmpty(),
            status = nativeChatWorkflowStatus(row.optString("status")),
            nodes = (0 until (nodes?.length() ?: 0)).mapNotNull node@{ nodeIndex ->
                val node = nodes?.optJSONObject(nodeIndex) ?: return@node null
                NativeChatWorkflowNode(
                    nodeId = node.optString("nodeId").trim().takeUnless { it == "null" }.orEmpty(),
                    title = node.optString("title").trim().takeUnless { it == "null" }.orEmpty(),
                    model = node.optString("model").trim().takeUnless { it == "null" }.orEmpty(),
                    status = node.optString("status").trim().takeUnless { it == "null" }.orEmpty(),
                )
            },
        )
    }.take(NATIVE_CHAT_WORKFLOW_LIMIT)
}

@Composable
internal fun nativeChatWorkflowColor(status: String): Color = when (status) {
    "running" -> NativeAccent
    "completed" -> if (MaterialTheme.colors.isLight) Color(0xFF245F48) else Color(0xFF8ED7B6)
    "failed" -> MaterialTheme.colors.error
    "waiting_approval", "stopped", "uncertain" ->
        if (MaterialTheme.colors.isLight) Color(0xFF8C621B) else Color(0xFFF0C97A)
    else -> NativeMuted
}

@Composable
internal fun NativeChatWorkflowDock(
    workflows: List<NativeChatWorkflow>,
    open: (NativeChatWorkflow) -> Unit,
    dismiss: (NativeChatWorkflow) -> Unit,
) {
    val active = workflows.filter { nativeChatWorkflowActive(it.status) }
    if (active.isEmpty()) return
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp).testTag("chatWorkflowDock"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        active.forEach { workflow ->
            key(workflow.id, workflow.runId) {
                NativeGlassSurface(shape = Radius.Card, kind = NativeGlassKind.DOCK) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        NativeChatWorkflowRow(workflow, Modifier.weight(1f)) { open(workflow) }
                        IconButton(
                            onClick = { dismiss(workflow) },
                            modifier = Modifier.size(48.dp).testTag("dismissChatWorkflow:" + workflow.id),
                        ) {
                            ModernIcon(R.drawable.ic_lucide_x, "收起工作流", Modifier.size(17.dp), NativeMuted)
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun NativeChatWorkflowRow(workflow: NativeChatWorkflow, modifier: Modifier = Modifier, open: () -> Unit) {
    val color = nativeChatWorkflowColor(workflow.status)
    val progress = nativeChatWorkflowProgress(workflow)
    Row(
        modifier.fillMaxWidth().heightIn(min = 48.dp).clip(Radius.Card)
            .clickable(onClick = open)
            .semantics { contentDescription = workflow.title + "，打开流程图" }
            .testTag("chatWorkflowCard:" + workflow.id)
            .padding(horizontal = 12.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ModernIcon(R.drawable.ic_lucide_activity, null, Modifier.size(16.dp), color)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                workflow.title, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                color = NativeInk, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            if (progress.isNotBlank()) Text(progress, fontSize = 11.sp, color = NativeMuted,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Text(nativeChatWorkflowLabel(workflow.status), fontSize = 11.sp,
            fontWeight = FontWeight.Medium, color = color, maxLines = 1)
    }
}
