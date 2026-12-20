package com.localcodex.control

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * /api/console-management/workflow-studio/ 的响应形状。
 *
 * 服务端由 components/local-console/src/workflow-studio.mjs 提供：
 * 创建/应用返回 workflow resource 本身，生成返回 {requestId,threadId,state}，
 * 计划来自 chat 的 plan 字段，运行详情带 nodes[{nodeId,title,model,...}]。
 * 手机只做展示和透传，不自行推断模型或步骤。
 */
internal data class StudioModel(
    val id: String,
    val label: String,
    val harness: String,
    val efforts: List<String>,
    val defaultEffort: String,
) {
    val display: String get() = label.ifBlank { id.substringAfter("::") }
}

internal data class StudioProject(val path: String, val name: String)

internal data class StudioStep(
    val id: String,
    val title: String,
    val instruction: String,
    val acceptance: String,
    val model: String,
    val effort: String,
    val parallelGroup: String = "",
)

internal data class StudioCatalog(
    val models: List<StudioModel> = emptyList(),
    val projects: List<StudioProject> = emptyList(),
    val coordinator: StudioModel? = null,
    val executor: StudioModel? = null,
)

internal data class StudioWorkflow(
    val id: String,
    val title: String,
    val projectPath: String,
    val permission: String,
    val coordinatorModel: String,
    val coordinatorEffort: String,
    val coordinatorThreadId: String,
    val executorModel: String,
    val executorEffort: String,
    val goal: String,
    val steps: List<StudioStep>,
)

internal data class StudioNode(
    val nodeId: String,
    val ordinal: Int,
    val title: String,
    val model: String,
    val effort: String,
    val status: String,
    val output: String,
    val error: String,
    val acceptance: String,
    // 真实运行会话与当前活动：后端 runView 已给，轨迹详情据此开只读会话入口。
    val threadId: String = "",
    val activity: String = "",
)

internal data class StudioApproval(
    val id: String,
    val title: String,
    val detail: String,
    val questions: List<Pair<String, String>>,
)

/**
 * 一条真实发生过的手工交接：上一步的结果文本实际被下一步收到。
 * from/to 是步骤 ID；只做投影，不参与执行顺序，也不替代顺序依赖。
 */
internal data class StudioHandoff(
    val id: String,
    val from: String,
    val to: String,
    val text: String,
    val createdAt: String,
)

/** 同一对步骤之间可能有多条交接（重试或多次沟通）；按首次出现保持服务端顺序。 */
internal data class StudioHandoffGroup(
    val from: String,
    val fromTitle: String,
    val to: String,
    val toTitle: String,
    val messages: List<StudioHandoff>,
)

internal data class StudioRun(
    val id: String,
    val workflowId: String,
    val status: String,
    val goal: String,
    val error: String,
    val done: Int,
    val total: Int,
    val activeNodeId: String,
    val nodes: List<StudioNode>,
    val approvals: List<StudioApproval>,
    val handoffs: List<StudioHandoffGroup> = emptyList(),
)

internal data class StudioChat(
    val threadId: String,
    val status: String,
    val messages: List<Pair<String, String>>,
    val approvals: List<StudioApproval>,
    val plan: StudioWorkflow?,
)

/** bootstrap 的目录与工作流列表；对话和运行记录各自单独读，避免一次请求太重。 */
internal data class StudioBootstrap(
    val catalog: StudioCatalog,
    val workflows: List<StudioWorkflow>,
    val selected: StudioWorkflow?,
)

internal fun JSONObject.studioText(key: String): String =
    optString(key).trim().takeUnless { it == "null" }.orEmpty()

internal fun JSONArray?.studioObjects(): List<JSONObject> =
    if (this == null) emptyList() else (0 until length()).mapNotNull(::optJSONObject)

internal fun JSONObject.studioModel(): StudioModel = StudioModel(
    id = studioText("id"),
    label = studioText("label"),
    harness = studioText("harness"),
    efforts = optJSONArray("efforts")?.let { array ->
        (0 until array.length()).mapNotNull { array.optString(it).takeIf(String::isNotBlank) }
    }.orEmpty(),
    defaultEffort = studioText("defaultEffort"),
)

internal fun JSONObject.studioProject(): StudioProject =
    StudioProject(studioText("path"), studioText("name").ifBlank { studioText("path").substringAfterLast('/') })

internal fun JSONObject.studioStep(): StudioStep = StudioStep(
    id = studioText("id"),
    title = studioText("title"),
    instruction = studioText("instruction"),
    acceptance = studioText("acceptance"),
    model = studioText("model"),
    effort = studioText("effort"),
    parallelGroup = studioText("parallelGroup"),
)

internal fun JSONObject.studioWorkflow(): StudioWorkflow {
    val coordinator = optJSONObject("coordinator")
    val executor = optJSONObject("executor")
    val definition = optJSONObject("definition")
    return StudioWorkflow(
        id = studioText("id"),
        title = studioText("title").ifBlank { studioText("goal").take(40).ifBlank { "工作流" } },
        projectPath = studioText("projectPath"),
        permission = studioText("permission"),
        coordinatorModel = coordinator?.studioText("model").orEmpty(),
        coordinatorEffort = coordinator?.studioText("effort").orEmpty(),
        coordinatorThreadId = coordinator?.studioText("threadId").orEmpty(),
        executorModel = executor?.studioText("model").orEmpty(),
        executorEffort = executor?.studioText("effort").orEmpty(),
        goal = studioText("goal").ifBlank { definition?.studioText("goal").orEmpty() },
        steps = definition?.optJSONArray("steps").studioObjects().map { it.studioStep() }.orEmpty(),
    )
}

internal fun JSONObject.studioApproval(): StudioApproval {
    // detail 是 JSON 字符串；questions 存在才渲染回答框，不存在就只给允许/拒绝。
    val parsed = runCatching { JSONObject(optString("detail")) }.getOrNull()
    val questions = parsed?.optJSONArray("questions").studioObjects().mapNotNull { question ->
        val id = question.studioText("id")
        if (id.isBlank()) null else id to question.studioText("question")
            .ifBlank { question.studioText("header") }.ifBlank { "请回答" }
    }.orEmpty()
    return StudioApproval(
        id = studioText("id"),
        title = studioText("title").ifBlank { "需要你的确认" },
        detail = studioText("detail").takeUnless { questions.isNotEmpty() }.orEmpty(),
        questions = questions,
    )
}

internal fun JSONObject.studioNode(): StudioNode = StudioNode(
    nodeId = studioText("nodeId"),
    ordinal = optInt("ordinal"),
    title = studioText("title"),
    model = studioText("model"),
    effort = studioText("effort"),
    status = studioText("status"),
    output = studioText("output"),
    error = studioText("error"),
    acceptance = studioText("acceptance"),
    threadId = studioText("threadId"),
    activity = studioText("activity"),
)

internal fun JSONObject.studioHandoff(): StudioHandoff = StudioHandoff(
    id = studioText("id"),
    from = studioText("from"),
    to = studioText("to"),
    text = studioText("text"),
    createdAt = studioText("createdAt"),
)

/**
 * 运行详情里的真实交接。旧网关没有 messages 字段，或者本就没有交接时为
 * 空；端点不在本次节点中的记录直接丢弃，宁可不画也不凭空造一条边。
 */
internal fun JSONArray?.studioHandoffGroups(nodes: List<StudioNode>): List<StudioHandoffGroup> {
    val titles = nodes.associate { it.nodeId to it.title.ifBlank { it.nodeId } }
    val groups = LinkedHashMap<Pair<String, String>, MutableList<StudioHandoff>>()
    for (message in studioObjects()) {
        val handoff = message.studioHandoff()
        if (handoff.from.isBlank() || handoff.to.isBlank() || handoff.from == handoff.to) continue
        if (handoff.from !in titles || handoff.to !in titles) continue
        groups.getOrPut(handoff.from to handoff.to) { mutableListOf() }.add(handoff)
    }
    return groups.map { (pair, messages) ->
        StudioHandoffGroup(
            from = pair.first, fromTitle = titles.getValue(pair.first),
            to = pair.second, toTitle = titles.getValue(pair.second),
            messages = messages,
        )
    }
}

internal fun JSONObject.studioRun(): StudioRun {
    val nodes = optJSONArray("nodes").studioObjects().map { it.studioNode() }
    val progress = optJSONObject("progress")
    return StudioRun(
        id = studioText("id"),
        workflowId = studioText("workflowId"),
        status = studioText("status"),
        goal = studioText("goal"),
        error = studioText("error"),
        done = progress?.optInt("done") ?: nodes.count { it.status == "completed" },
        total = progress?.optInt("total") ?: nodes.size,
        activeNodeId = studioText("activeNodeId").ifBlank {
            nodes.firstOrNull { it.status == "running" || it.status == "waiting_approval" }?.nodeId.orEmpty()
        },
        nodes = nodes,
        approvals = optJSONArray("approvals").studioObjects().map { it.studioApproval() },
        handoffs = optJSONArray("messages").studioHandoffGroups(nodes),
    )
}

internal fun JSONObject.studioChat(): StudioChat = StudioChat(
    threadId = studioText("threadId"),
    status = studioText("status"),
    messages = optJSONArray("messages").studioObjects().mapNotNull { message ->
        val text = message.studioText("text")
        if (text.isBlank()) null else message.studioText("role") to text
    },
    approvals = optJSONArray("approvals").studioObjects().map { it.studioApproval() },
    plan = optJSONObject("plan")?.let { plan ->
        StudioWorkflow(
            id = "",
            title = plan.studioText("title"),
            projectPath = "",
            permission = "",
            coordinatorModel = "",
            coordinatorEffort = "",
            coordinatorThreadId = "",
            executorModel = "",
            executorEffort = "",
            goal = plan.studioText("goal"),
            steps = plan.optJSONArray("steps").studioObjects().map { it.studioStep() },
        ).takeIf { it.steps.isNotEmpty() }
    },
)

/** bootstrap 把 catalog 的三个键平铺在顶层：models/projects/defaults。 */
internal fun JSONObject.studioBootstrap(): StudioBootstrap {
    val defaults = optJSONObject("defaults")
    return StudioBootstrap(
        catalog = StudioCatalog(
            models = optJSONArray("models").studioObjects().map { it.studioModel() },
            projects = optJSONArray("projects").studioObjects().map { it.studioProject() },
            coordinator = defaults?.optJSONObject("coordinator")?.studioModel(),
            executor = defaults?.optJSONObject("executor")?.studioModel(),
        ),
        workflows = optJSONArray("workflows").studioObjects().map { it.studioWorkflow() },
        selected = optJSONObject("workflow")?.studioWorkflow(),
    )
}

/** 请求 ID 只在一次点击的生命周期里生成，重试复用同一个值，服务端据此去重。 */
internal fun studioRequestId(prefix: String): String = "$prefix-" + UUID.randomUUID()

/** 界面只按服务端给的终态收敛；空白状态不算活动，避免把「没有运行」当成进行中。 */
internal fun studioRunActive(status: String): Boolean =
    status.isNotBlank() && status !in setOf("completed", "failed", "stopped")

internal fun studioNodeActive(status: String): Boolean =
    status == "running" || status == "waiting_approval"
