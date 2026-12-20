package com.localcodex.control

import org.json.JSONObject

/**
 * 项目列表里的工作流状态。网关只返回真正在跑的运行（running/waiting_approval），
 * 手机端不再自己推断进度，也不落缓存：读不到就不显示，避免留下假的「运行中」。
 */
data class NativeProjectActivity(
    val projectPath: String,
    val workflowId: String,
    val runId: String,
    val activeCount: Int,
    val state: String,
)

internal const val NATIVE_PROJECT_ACTIVITY_PATH = "/api/console-management/workflow-studio/project-activity"
internal const val NATIVE_PROJECT_ACTIVITY_CAPABILITY = "workflow-project-activity"

/** 刷新节奏：有在跑的项目时跟进，空或读失败时低频重试；没有次数上限，超时不清掉真实状态。 */
internal const val NATIVE_PROJECT_ACTIVITY_POLL_MS = 20_000L
internal const val NATIVE_PROJECT_ACTIVITY_IDLE_POLL_MS = 45_000L

private val nativeProjectActivityStates = setOf("running", "waiting_approval")

internal fun nativeProjectActivityEntries(json: JSONObject): List<NativeProjectActivity> {
    val rows = json.optJSONArray("projects") ?: return emptyList()
    return (0 until rows.length()).mapNotNull { index ->
        val row = rows.optJSONObject(index) ?: return@mapNotNull null
        val projectPath = row.optString("projectPath").trim()
        val state = row.optString("state").trim()
        if (projectPath.isBlank() || state !in nativeProjectActivityStates) return@mapNotNull null
        NativeProjectActivity(
            projectPath = projectPath,
            workflowId = row.optString("workflowId").trim().takeUnless { it == "null" }.orEmpty(),
            runId = row.optString("runId").trim().takeUnless { it == "null" }.orEmpty(),
            activeCount = row.optInt("activeCount", 1).coerceAtLeast(1),
            state = state,
        )
    }
}

internal fun nativeProjectActivityFor(
    activities: List<NativeProjectActivity>,
    projectPath: String,
): NativeProjectActivity? {
    if (projectPath.isBlank()) return null
    val target = nativePath(projectPath)
    return activities.firstOrNull { nativePath(it.projectPath) == target }
}

internal fun nativeProjectActivityLabel(activity: NativeProjectActivity): String =
    if (activity.activeCount > 1) "工作流运行中 · ${activity.activeCount}" else "工作流运行中"
