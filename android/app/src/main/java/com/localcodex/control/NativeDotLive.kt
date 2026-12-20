package com.localcodex.control

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/** 无事件时的兜底补拉间隔：只在有进行中的轮次/委派运行时才真正发请求，空闲不轮询。 */
internal const val DOT_LIVE_FALLBACK_MS = 15_000L

/** 事件合并窗口：突发事件只补拉一次，避免流式输出期间反复请求。 */
internal const val DOT_LIVE_DEBOUNCE_MS = 300L

/** 连接状态变化触发补拉（断线重连后把离线期间的变化一次拉齐）。 */
private val DOT_CONNECTION_EVENT_TYPES = setOf(
    "connection.opened",
    "connection.closed",
    "connection.failed",
)

/** 跟踪正文、动作和状态变化；下游按固定时间窗合并。 */
private val DOT_LIVE_EVENT_TYPES = setOf(
    "thread.started",
    "turn.started",
    "turn.completed",
    "user.message",
    "message.delta",
    "tool.started",
    "tool.completed",
    "plan.updated",
    "approval.requested",
    "approval.resolved",
    "goal.completed",
    "error",
)

/** 新主机在变化响应里带顶层 cursor；旧主机没有，保持空游标按全量结构解析。 */
internal fun JSONObject.dotChatCursor(): String = optString("cursor").trim()

/** 无变化响应为 {unchanged:true, cursor}，不能覆盖现有的状态/审批/计划。 */
internal fun JSONObject.dotChatUnchanged(): Boolean = optBoolean("unchanged", false)

/**
 * Dot 直播订阅的持有者：按连接归属，每条工作流一份独立 chat 游标，
 * 外加本轮请求版本与截止时间。只在效果/协程里写，不在组合体正文回写。
 */
internal class NativeDotLiveState {
    val chatCursors = mutableMapOf<String, String>()
    var chatRequest = 0L
    var viewRequest = 0L
    var roundDeadlineMs: Long = 0L

    fun chatCursor(workflowId: String): String = chatCursors[workflowId].orEmpty()

    fun storeChatCursor(workflowId: String, cursor: String) {
        if (cursor.isBlank()) chatCursors.remove(workflowId) else chatCursors[workflowId] = cursor
    }
}

/**
 * 是否值得为这次事件补拉：必须来自当前连接（同一 GatewayClient 实例），
 * 且事件命中被跟踪的线程（协调器线程或委派节点线程）；连接事件直接放行。
 * 前台/页面激活由订阅效果的键门控，不在这里重复判断。
 */
internal fun nativeDotShouldRefresh(
    shared: SharedGatewayEvent,
    client: GatewayClient?,
    threadIds: Set<String>,
): Boolean {
    if (client == null || shared.client !== client) return false
    val event = shared.event
    if (event.type in DOT_CONNECTION_EVENT_TYPES) return true
    if (event.type !in DOT_LIVE_EVENT_TYPES) return false
    return event.threadId.isNotBlank() && event.threadId in threadIds
}

/**
 * 复用进程级共享连接订阅 Dot 事件：不新建 WebSocket。
 * 页面未激活、应用不在前台或未连接时效果直接返回，不轮询；
 * 重连/回前台/跟踪线程变化时先补拉一次，之后靠事件合并补拉，
 * 长时间无事件且确有进行中的轮次时才低频兜底拉一次（游标无变化只回短响应）。
 *
 * [onRefresh] 收到触发线程 id（兜底与连接事件为 null），供调用方分流到对话或委派运行。
 */
@Composable
internal fun NativeDotLiveRefresh(
    client: GatewayClient?,
    connected: Boolean,
    active: Boolean,
    foreground: Boolean,
    threadIds: Set<String>,
    watching: Boolean,
    onRefresh: suspend (String?) -> Unit,
) {
    val latestOnRefresh by rememberUpdatedState(onRefresh)
    val latestWatching by rememberUpdatedState(watching)
    val latestClient by rememberUpdatedState(client)
    val latestThreadIds by rememberUpdatedState(threadIds)
    var started by remember(client) { mutableStateOf(false) }

    LaunchedEffect(client, connected, active, foreground) {
        if (client == null || !connected || !active || !foreground) return@LaunchedEffect

        suspend fun runRefresh(threadId: String?) {
            try {
                latestOnRefresh(threadId)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // 一次补拉失败不终结订阅：下一次事件或兜底还会再拉。
            }
        }

        // 首次进入已有初始加载，不重复拉；之后每次效果重建（重连、回前台、线程变化）先补拉一次。
        if (started) runRefresh(null) else started = true

        // 只合并唤醒信号。不同线程同时变化时，协调器和委派视图都要更新。
        val signals = Channel<Unit>(Channel.CONFLATED)
        val pending = mutableSetOf<String>()
        coroutineScope {
            val collector = launch {
                kotlinx.coroutines.flow.merge(ProcessGatewayCoordinator.events, ProcessGatewayCoordinator.streamingEvents).collect { shared ->
                    if (nativeDotShouldRefresh(shared, latestClient, latestThreadIds)) {
                        pending.add(shared.event.threadId)
                        signals.trySend(Unit)
                    }
                }
            }
            try {
                while (isActive) {
                    val first = withTimeoutOrNull(DOT_LIVE_FALLBACK_MS) { signals.receive() }
                    if (first == null) {
                        if (latestWatching) runRefresh(null)
                        continue
                    }
                    delay(DOT_LIVE_DEBOUNCE_MS)
                    signals.tryReceive()
                    val threadId = pending.singleOrNull()?.takeIf(String::isNotBlank)
                    pending.clear()
                    runRefresh(threadId)
                }
            } finally {
                collector.cancel()
            }
        }
    }
}
