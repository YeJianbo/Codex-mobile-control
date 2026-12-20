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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * 会话管理把「正在编辑的筛选」和「已经生效的筛选」分开：翻页、刷新、首页和
 * 分类标签都只能用后者，否则用户只是输入了搜索词或改了高级条件，列表就会被
 * 悄悄换掉。这里用真实入口加记录请求的假网关验证发出去的查询串。
 */
class NativeSessionManagementUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val app: Application get() = ApplicationProvider.getApplicationContext<Application>()

    private data class SessionRead(
        val archived: String,
        val source: String,
        val search: String,
        val cwd: String,
        val cursor: String?,
    )

    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun session(id: String, title: String) = JSONObject()
        .put("id", id).put("title", title).put("cwd", "F:\\Code\\demo")
        .put("updatedAt", 1792022400).put("status", "completed").put("activity", "idle")
        .put("isSubagent", false).put("logBytes", 2048)

    private fun page(rows: List<JSONObject>, next: String? = null) = JSONObject()
        .put("threads", JSONArray(rows))
        .put("projects", JSONArray(listOf("F:\\Code\\demo")))
        .put("pageLogBytes", 4096).put("unknownSizes", 0)
        .apply { if (next != null) put("nextCursor", next) }
        .toString()

    private fun startGateway(reads: CopyOnWriteArrayList<SessionRead>, sessions: (SessionRead) -> MockResponse): MockWebServer {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl!!
                return when (url.encodedPath) {
                    "/health" -> json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1,"capabilities":[]}""")
                    "/ws" -> MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send("""{"type":"connected","protocolVersion":1,"capabilities":[]}""")
                        }
                    })
                    "/api/sidebar", "/api/threads" -> json("""{"threads":[],"projects":[],"allowedProjects":[]}""")
                    "/api/mobile-management/sessions" -> {
                        val read = SessionRead(
                            url.queryParameter("archived").orEmpty(),
                            url.queryParameter("source").orEmpty(),
                            url.queryParameter("search").orEmpty(),
                            url.queryParameter("cwd").orEmpty(),
                            url.queryParameter("cursor"),
                        )
                        reads.add(read)
                        sessions(read)
                    }
                    else -> json("{}")
                }
            }
        }
        server.start()
        return server
    }

    private fun list() = ui.onNodeWithTag("sessionManagementList")

    private fun mount(vm: NativeViewModel) {
        ui.setContent {
            MaterialTheme {
                CompositionLocalProvider(LocalManagementPageActive provides true) {
                    NativeSessionManagement(vm, back = {})
                }
            }
        }
    }

    private fun open(vm: NativeViewModel, server: MockWebServer, firstRow: String) {
        val address = "http://127.0.0.1:${server.port}"
        mount(vm)
        ui.runOnUiThread { vm.connect(address, "session-fixture") }
        awaitRow(firstRow)
    }

    // Lazy rows can start below the viewport, so compose them by scrolling the list.
    private fun awaitRow(id: String) = ui.waitUntil(15_000) {
        runCatching { list().performScrollToNode(hasTestTag("managedSession:$id")) }.isSuccess
    }

    private fun reveal(matcher: SemanticsMatcher) = list().performScrollToNode(matcher)

    private fun tab(label: String) = hasText(label) and isSelectable()

    private fun awaitRead(reads: CopyOnWriteArrayList<SessionRead>, before: Int) =
        ui.waitUntil(15_000) { reads.size > before }

    private fun awaitRefreshReady() = ui.waitUntil(15_000) {
        ui.onAllNodes(hasContentDescription("刷新") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }

    private fun awaitText(value: String) = ui.waitUntil(15_000) {
        runCatching { list().performScrollToNode(hasText(value)) }.isSuccess
    }

    @Test
    fun pagingRefreshAndTabsUseTheAppliedFiltersAndKeepTheEditedSearch() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val reads = CopyOnWriteArrayList<SessionRead>()
        val secondPageReads = AtomicInteger()
        val server = startGateway(reads) { read ->
            when {
                read.archived == "true" && read.source == "subagent" && read.search == "alpha" ->
                    json(page(listOf(session("a-beta", "归档子代理命中"))))
                read.archived == "true" && read.search == "alpha" -> json(page(listOf(session("a-alpha", "归档搜索命中"))))
                read.archived == "true" && read.source == "subagent" -> json(page(listOf(session("s-one", "子代理会话丁"))))
                read.archived == "true" -> json(page(listOf(session("a-one", "归档会话丙"))))
                // 第二次读同一游标就是刷新；换一个标题才能确认刷新真的完成并落了盘。
                read.cursor == "c2" && secondPageReads.incrementAndGet() == 1 ->
                    json(page(listOf(session("c-two", "第二页会话"))))
                read.cursor == "c2" -> json(page(listOf(session("c-two", "第二页刷新"))))
                else -> json(page(listOf(session("c-one", "首页会话甲")), next = "c2"))
            }
        }
        val vm = NativeViewModel(app)
        try {
            open(vm, server, "c-one")
            // 只是输入搜索词，不该产生任何请求。
            val typed = reads.size
            reveal(hasTestTag("sessionSearch"))
            ui.onNodeWithTag("sessionSearch").performTextInput("alpha")
            assertTrue("typing must stay a draft", typed == reads.size)

            // 下一页和刷新沿用已应用的条件，不把草稿搜索发给网关。
            reveal(hasText("下一页"))
            var before = reads.size
            ui.onNodeWithText("下一页").performClick()
            awaitRead(reads, before)
            awaitRow("c-two")
            assertEquals(SessionRead("false", "interactive", "", "", "c2"), reads.last())

            awaitRefreshReady()
            before = reads.size
            ui.onNodeWithContentDescription("刷新").performClick()
            awaitRead(reads, before)
            awaitRefreshReady()
            assertEquals(SessionRead("false", "interactive", "", "", "c2"), reads.last())

            // 首页同样从已应用条件重新读取，草稿搜索既不提交也不丢失。
            reveal(hasText("首页"))
            before = reads.size
            ui.onNodeWithText("首页").performClick()
            awaitRead(reads, before)
            awaitRow("c-one")
            reveal(hasTestTag("sessionSearch"))
            ui.onNodeWithTag("sessionSearch").assertTextContains("alpha")

            // 标签只改变分类并用已应用条件从首页读取，搜索草稿保持原样。
            reveal(tab("已归档"))
            before = reads.size
            ui.onNode(tab("已归档")).performClick()
            awaitRead(reads, before)
            awaitRow("a-one")
            assertEquals(SessionRead("true", "interactive", "", "", null), reads.last())
            reveal(hasTestTag("sessionSearch"))
            ui.onNodeWithTag("sessionSearch").assertTextContains("alpha")
            reveal(tab("已归档"))
            ui.onNode(tab("已归档")).assertIsSelected()
            ui.onNode(tab("当前会话")).assertIsNotSelected()
            reveal(hasText("未应用"))
            ui.onNodeWithText("未应用").assertExists()

            // 来源标签同样只提交已应用条件：草稿搜索和刚选中的已归档都保留。
            reveal(tab("子代理会话"))
            before = reads.size
            ui.onNode(tab("子代理会话")).performClick()
            awaitRead(reads, before)
            awaitRow("s-one")
            assertEquals(SessionRead("true", "subagent", "", "", null), reads.last())
            reveal(tab("子代理会话"))
            ui.onNode(tab("子代理会话")).assertIsSelected()
            ui.onNode(tab("主会话")).assertIsNotSelected()
            reveal(hasTestTag("sessionSearch"))
            ui.onNodeWithTag("sessionSearch").assertTextContains("alpha")

            // 草稿仍然可以显式应用，把编辑中的搜索和当前分类一起提交。
            reveal(hasText("应用"))
            before = reads.size
            ui.onNodeWithText("应用").performClick()
            awaitRead(reads, before)
            awaitRow("a-beta")
            assertEquals(SessionRead("true", "subagent", "alpha", "", null), reads.last())
            reveal(hasTestTag("sessionSearch"))
            ui.onNodeWithTag("sessionSearch").assertTextContains("alpha")
            ui.onNodeWithText("未应用").assertDoesNotExist()
            reveal(hasText("归档子代理命中"))
            ui.onNodeWithText("归档子代理命中").assertExists()
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }

    @Test
    fun aFailedTabReadKeepsTheLoadedCategoryAndRows() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val reads = CopyOnWriteArrayList<SessionRead>()
        val server = startGateway(reads) { read ->
            if (read.archived == "true") MockResponse().setResponseCode(503)
                .setHeader("Content-Type", "application/json").setBody("""{"error":"会话库暂不可用"}""")
            else json(page(listOf(session("c-one", "首页会话甲"))))
        }
        val vm = NativeViewModel(app)
        try {
            open(vm, server, "c-one")
            reveal(tab("已归档"))
            val before = reads.size
            ui.onNode(tab("已归档")).performClick()
            awaitRead(reads, before)
            ui.waitUntil(15_000) { ui.onAllNodesWithText("会话库暂不可用", substring = true).fetchSemanticsNodes().isNotEmpty() }
            // 分类展示对应真正加载成功的结果，旧列表还在。
            ui.onNode(tab("当前会话")).assertIsSelected()
            ui.onNode(tab("已归档")).assertIsNotSelected()
            awaitRow("c-one")
            ui.onNodeWithText("首页会话甲").assertExists()

            // 失败之后刷新仍走已应用分类，不会提交未生效的归档选择。
            awaitRefreshReady()
            val refreshed = reads.size
            ui.onNodeWithContentDescription("刷新").performClick()
            awaitRead(reads, refreshed)
            ui.waitUntil(15_000) {
                ui.onAllNodesWithText("会话库暂不可用", substring = true).fetchSemanticsNodes().isEmpty()
            }
            assertEquals("false", reads.last().archived)
            awaitRow("c-one")
            ui.onNodeWithText("首页会话甲").assertExists()
        } finally {
            ui.runOnUiThread { vm.disconnect() }
            server.shutdown()
        }
    }
}
