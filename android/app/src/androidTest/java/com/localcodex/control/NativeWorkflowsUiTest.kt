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
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

/**
 * 工作流详情的阶段性行为：手动展开不被刷新抢回、运行中自动续读、
 * 终态停止、失败保留旧数据。只用 MockWebServer，不连用户电脑。
 */
class NativeWorkflowsUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val app: Application get() = ApplicationProvider.getApplicationContext<Application>()
    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun detailBody(status: String, nodeStatus: String): String {
        val nodes = listOf(
            """{"id":1,"kind":"world-run","phase":"定位","status":"completed"}""",
            """{"id":2,"kind":"ask","actor":"实现者","phase":"实现","status":"$nodeStatus"}""",
            """{"id":3,"kind":"ask","actor":"验证者","phase":"验证","status":"$nodeStatus"}""",
        ).joinToString(",")
        return JSONObject()
            .put("id", "run-live")
            .put("name", "夜间界面优化")
            .put("status", status)
            .put("progress", JSONObject().put("done", 1).put("total", 3))
            .put("phases", JSONArray(listOf("定位", "实现", "验证")))
            .put("nodes", JSONArray("[$nodes]"))
            .toString()
    }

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
                    NativeWorkflows(vm, onClose = {})
                }
            }
        }
    }

    private fun openDetail(vm: NativeViewModel, server: MockWebServer) {
        val address = "http://127.0.0.1:${server.port}"
        mount(vm)
        ui.runOnUiThread { vm.connect(address, "workflow-fixture") }
        ui.waitUntil(15_000) { ui.onAllNodesWithText("夜间界面优化").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("workflow-run").performClick()
        ui.waitUntil(15_000) { ui.onAllNodesWithText("实现").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun refreshingTheSameRunKeepsPhasesTheUserOpened() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val detailReads = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/workflows" -> json("""{"runs":[{"id":"run-live","name":"夜间界面优化","status":"running","steps":{"done":1,"total":3}}]}""")
                "/api/workflows/run-live" -> {
                    detailReads.incrementAndGet()
                    // 状态不变：阶段默认展开集合应完全一致，用户改动要保留。
                    json(detailBody("running", "running"))
                }
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)
            // 运行中的阶段默认展开；已完成的第一阶段默认收起。
            ui.onNodeWithText("实现").assertIsDisplayed()
            ui.onNodeWithText("验证").assertIsDisplayed()
            ui.onAllNodesWithText("运行工具").fetchSemanticsNodes().let { assertTrue("定位 starts collapsed", it.isEmpty()) }
            ui.onNodeWithText("定位").performClick()
            ui.onNodeWithText("运行工具").assertIsDisplayed()
            ui.onNodeWithText("验证").performClick()
            ui.onAllNodesWithText("验证者").fetchSemanticsNodes().let { assertTrue("验证 collapsed", it.isEmpty()) }
            // 手动刷新同一条 run。
            ui.onNodeWithContentDescription("刷新详情").performClick()
            ui.waitUntil(15_000) { detailReads.get() >= 2 }
            ui.onNodeWithText("运行工具").assertIsDisplayed()
            ui.onAllNodesWithText("验证者").fetchSemanticsNodes().let { assertTrue("验证 stays collapsed", it.isEmpty()) }
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }

    @Test fun runningDetailKeepsUpdatingUntilTerminalAndStopsAfter() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val detailReads = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/workflows" -> json("""{"runs":[{"id":"run-live","name":"夜间界面优化","status":"running","steps":{"done":1,"total":3}}]}""")
                "/api/workflows/run-live" -> {
                    val read = detailReads.incrementAndGet()
                    // 第四次读取起进入终态，页面应停止续读。
                    when {
                        read >= 4 -> json(detailBody("completed", "completed"))
                        read >= 2 -> json(detailBody("running", "completed"))
                        else -> json(detailBody("running", "running"))
                    }
                }
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)
            // 没有点任何刷新，运行中的详情应在后台续读到终态。
            // 用标题行的「运行中」消失判断终态，而不是节点上的「已完成」。
            ui.waitUntil(20_000) { ui.onAllNodesWithText("运行中").fetchSemanticsNodes().isEmpty() }
            val settled = detailReads.get()
            assertTrue("automatic refresh should have run", settled >= 4)
            Thread.sleep(6_000)
            assertEquals("polling must stop at the terminal state", settled, detailReads.get())
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }

    @Test fun anInitiallyTerminalDetailUpdatesTheListOnReturn() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val detailReads = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/workflows" -> json("""{"runs":[{"id":"run-live","name":"夜间界面优化","status":"running"}]}""")
                "/api/workflows/run-live" -> {
                    detailReads.incrementAndGet()
                    json(detailBody("completed", "completed"))
                }
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)
            ui.onNodeWithContentDescription("返回").performClick()
            // 新列表无分区次级标题；返回后条目状态以详情终态为准，显示「已完成」。
            ui.onNodeWithText("进行中").assertDoesNotExist()
            ui.onNodeWithText("已完成").assertExists()
            ui.onNodeWithTag("workflow-run").assertIsDisplayed()
            assertEquals(1, detailReads.get())
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }

    @Test fun repeatedFailedReadsKeepTheDetailAndAllowRetry() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val detailReads = AtomicInteger()
        val server = startGateway { request ->
            when (request.requestUrl!!.encodedPath) {
                "/api/workflows" -> json("""{"runs":[{"id":"run-live","name":"夜间界面优化","status":"running","steps":{"done":1,"total":3}}]}""")
                "/api/workflows/run-live" -> {
                    when (detailReads.incrementAndGet()) {
                        1 -> json(detailBody("running", "running"))
                        in 2..6 -> MockResponse().setResponseCode(503).setHeader("Content-Type", "application/json")
                            .setBody("""{"error":"工作流库暂不可用"}""")
                        else -> json(detailBody("completed", "completed"))
                    }
                }
                else -> json("{}")
            }
        }
        val vm = NativeViewModel(app)
        try {
            openDetail(vm, server)
            ui.waitUntil(40_000) { ui.onAllNodesWithText("重试").fetchSemanticsNodes().isNotEmpty() }
            assertEquals(6, detailReads.get())
            ui.onNodeWithText("实现").assertExists()
            ui.onNodeWithText("夜间界面优化").assertExists()
            ui.onNodeWithText("重试").performClick()
            ui.waitUntil(15_000) { detailReads.get() >= 7 && ui.onAllNodesWithText("运行中").fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithText("重试").assertDoesNotExist()
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }
}
