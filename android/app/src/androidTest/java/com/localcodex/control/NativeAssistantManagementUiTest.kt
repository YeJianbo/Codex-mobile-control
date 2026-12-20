package com.localcodex.control

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.material.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * 个人助理把轮询读错误和命令错误分开记账。这里用真实入口加假网关验证：
 * 列表读取一直失败时详情仍独立续读，详情 503 恢复后只清读错误并保留数据；
 * 真实提交失败留在 error 里，之后手动刷新成功也不会把它吞掉。
 */
class NativeAssistantManagementUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val app: Application get() = ApplicationProvider.getApplicationContext<Application>()

    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun unavailable(message: String) = MockResponse().setResponseCode(503)
        .setHeader("Content-Type", "application/json").setBody("""{"error":"$message"}""")

    private fun catalog() = JSONObject()
        .put("models", JSONArray(listOf(JSONObject()
            .put("executor", "codex").put("harness", "codex").put("model", "gpt-6.1-sol")
            .put("displayName", "Sol").put("available", true).put("defaultReasoningEffort", "medium")
            .put("supportedReasoningEfforts", JSONArray(listOf(JSONObject()
                .put("reasoningEffort", "medium").put("description", "中")))))))
        .put("backends", JSONArray()).put("errors", JSONArray())
        .put("defaultModel", JSONObject().put("executor", "codex").put("model", "gpt-6.1-sol"))
        .toString()

    private fun projects() = JSONObject()
        .put("projects", JSONArray(listOf(JSONObject().put("name", "演示项目").put("path", "F:\\Code\\demo"))))
        .toString()

    private fun task(title: String) = JSONObject()
        .put("id", "task-live").put("title", title).put("projectPath", "F:\\Code\\demo")
        .put("executor", "codex").put("harness", "codex").put("model", "gpt-6.1-sol")
        .put("threadId", "thread-live").put("state", "completed")

    private fun listBody(rows: List<JSONObject>) = JSONObject()
        .put("tasks", JSONArray(rows)).put("capabilities", JSONObject()).toString()

    private fun detailBody(title: String = "夜间整理文档") = JSONObject()
        .put("task", task(title))
        .put("receiptMissing", false)
        .put("history", JSONObject().put("status", "completed").put("threadId", "thread-live").put("events", JSONArray()))
        .put("approvals", JSONArray())
        .toString()

    private fun startGateway(handler: (RecordedRequest) -> MockResponse): MockWebServer {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl!!.encodedPath) {
                    "/health" -> json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1,"capabilities":[]}""")
                    "/ws" -> MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send("""{"type":"connected","protocolVersion":1,"capabilities":[]}""")
                        }
                    })
                    "/api/sidebar", "/api/threads" -> json("""{"threads":[],"projects":[],"allowedProjects":[]}""")
                    else -> handler(request)
                }
            }
        }
        server.start()
        return server
    }

    private fun mount(vm: NativeViewModel) {
        ui.setContent {
            MaterialTheme {
                CompositionLocalProvider(LocalManagementPageActive provides true) {
                    NativeAssistantManagement(vm, back = {})
                }
            }
        }
    }

    private fun list() = ui.onNodeWithTag("assistantManagementList")

    private fun awaitRow() = ui.waitUntil(15_000) {
        runCatching { list().performScrollToNode(hasTestTag("assistantTask:task-live")) }.isSuccess
    }

    private fun openDetail(vm: NativeViewModel, server: MockWebServer) {
        // server.port 只能在 UI 线程之外读取，runOnUiThread 里不碰 server.url()。
        val address = "http://127.0.0.1:${server.port}"
        mount(vm)
        ui.runOnUiThread { vm.connect(address, "assistant-fixture") }
        awaitRow()
        ui.onNodeWithText("夜间整理文档").performClick()
        // 详情复用同一个列表状态，先回到顶部再确认详情内容已渲染。
        ui.waitUntil(15_000) { runCatching { list().performScrollToIndex(0) }.isSuccess }
        ui.waitUntil(15_000) {
            ui.onAllNodesWithText("当前状态").fetchSemanticsNodes().isNotEmpty() &&
                ui.onAllNodesWithText("夜间整理文档").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun aFailedListReadStillRefreshesTheDetailAndClearsOnlyTheReadError() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val failing = AtomicBoolean(false)
        val listFailures = AtomicInteger()
        val failingDetailReads = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/mobile-management/assistant/catalog" -> json(catalog())
                "/api/mobile-management/assistant/projects" -> json(projects())
                "/api/mobile-management/assistant/tasks" ->
                    if (failing.get()) {
                        listFailures.incrementAndGet()
                        unavailable("任务列表暂不可用")
                    } else json(listBody(listOf(task("夜间整理文档"))))
                // 列表失败期间详情仍会独立读取：先连败两轮，再在同一列表失败下恢复。
                "/api/mobile-management/assistant/tasks/task-live" ->
                    if (failing.get() && failingDetailReads.incrementAndGet() <= 2) unavailable("任务详情暂不可用")
                    else json(detailBody(if (failing.get()) "夜间整理文档·已恢复" else "夜间整理文档"))
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)

            // 列表从下一轮起持续失败，详情先失败两轮：旧详情保留，提示说明在看上次结果。
            failing.set(true)
            ui.waitUntil(20_000) {
                ui.onAllNodesWithText("读取失败，显示上次结果", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            ui.waitUntil(15_000) {
                runCatching { list().performScrollToNode(hasText("夜间整理文档")) }.isSuccess
            }
            ui.onNodeWithText("夜间整理文档").assertExists()

            // 列表仍在失败，详情却恢复成功：读错误清空、数据换成本地刷新到的新内容。
            // 列表失败会跳过同轮详情读取的实现会一直停在失败提示，等不到这个标题。
            ui.waitUntil(20_000) {
                runCatching { list().performScrollToNode(hasText("夜间整理文档·已恢复")) }.isSuccess
            }
            list().performScrollToIndex(0)
            ui.onAllNodesWithText("读取失败", substring = true).fetchSemanticsNodes()
                .let { assertTrue("a recovered detail read must clear the read error", it.isEmpty()) }
            ui.onNodeWithText("夜间整理文档·已恢复").assertExists()
            assertTrue("the list must keep failing after the detail recovers", listFailures.get() >= 2)
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }

    @Test
    fun aFailedSubmissionStaysVisibleAfterASuccessfulRefresh() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val listReads = AtomicInteger()
        val continuePosts = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/mobile-management/assistant/catalog" -> json(catalog())
                "/api/mobile-management/assistant/projects" -> json(projects())
                "/api/mobile-management/assistant/tasks" -> {
                    listReads.incrementAndGet()
                    json(listBody(listOf(task("夜间整理文档"))))
                }
                "/api/mobile-management/assistant/tasks/task-live" -> json(detailBody())
                "/api/mobile-management/assistant/tasks/task-live/continue" -> {
                    continuePosts.incrementAndGet()
                    MockResponse().setResponseCode(502).setHeader("Content-Type", "application/json")
                        .setBody("""{"error":"电脑端没有接受这次提交"}""")
                }
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)
            ui.waitUntil(15_000) {
                runCatching { list().performScrollToNode(hasTestTag("continueAssistantTask")) }.isSuccess
            }
            list().performScrollToNode(hasText("继续这个任务"))
            ui.onNode(hasSetTextAction()).performTextInput("补充核对结果")
            list().performScrollToNode(hasTestTag("continueAssistantTask"))
            ui.onNodeWithTag("continueAssistantTask").assertIsEnabled().performClick()
            ui.waitUntil(20_000) { continuePosts.get() >= 1 }
            ui.waitUntil(20_000) {
                runCatching { list().performScrollToNode(hasText("电脑端没有接受这次提交", substring = true)) }.isSuccess
            }

            // 手动刷新成功之后命令错误仍在，页面也没有出现读错误。
            val before = listReads.get()
            ui.onNodeWithContentDescription("刷新").performClick()
            ui.waitUntil(20_000) { listReads.get() > before }
            ui.waitUntil(15_000) {
                runCatching { list().performScrollToNode(hasText("电脑端没有接受这次提交", substring = true)) }.isSuccess
            }
            ui.onAllNodesWithText("读取失败", substring = true).fetchSemanticsNodes()
                .let { assertTrue("a successful refresh must not clear the submission error", it.isEmpty()) }
            ui.waitUntil(15_000) {
                runCatching { list().performScrollToNode(hasText("夜间整理文档")) }.isSuccess
            }
            ui.onNodeWithText("夜间整理文档").assertExists()
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }
}
