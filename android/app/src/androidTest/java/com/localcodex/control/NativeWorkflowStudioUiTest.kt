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
 * 自有工作流的编排闭环：生成 → 预览 → 确认 → 运行 → 恢复读取。
 * 服务端契约按 components/local-console/src/workflow-studio.mjs 伪造：
 * 创建/应用返回 workflow resource 本身，生成返回回执，计划来自 chat.plan，
 * 运行详情带 nodes[{nodeId,title,model,...}]。全程 MockWebServer，不连用户电脑。
 */
class NativeWorkflowStudioUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val app: Application get() = ApplicationProvider.getApplicationContext<Application>()
    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    /** 按 路径 → 最后一次请求体 记录，用于断言「提交了什么、提交了几次」。 */
    private val bodies = CopyOnWriteArrayList<Pair<String, String>>()
    private fun bodyOf(action: String): String? = bodies.lastOrNull { it.first.endsWith(action) }?.second
    private fun countOf(action: String): Int = bodies.count { it.first.endsWith(action) }
    private val detailReads = AtomicInteger()
    private val generateCalls = AtomicInteger()
    private val startCalls = AtomicInteger()

    private fun workflowBody(steps: String): JSONObject = JSONObject()
        .put("id", "wf-1")
        .put("title", "登录页改分步引导")
        .put("projectPath", "F:/work/app")
        .put("permission", "auto")
        .put("coordinator", JSONObject().put("model", "codex::sol").put("effort", "high").put("threadId", "thread-1"))
        .put("executor", JSONObject().put("model", "zcode::ecnu-plus").put("effort", "high"))
        .put("goal", "把登录页改成分步引导")
        .put("definition", JSONObject().put("version", 1).put("steps", JSONArray(steps)))

    private fun planJson(): JSONObject = JSONObject()
        .put("title", "登录页改分步引导")
        .put("goal", "把登录页改成分步引导")
        .put("steps", JSONArray().apply {
            put(JSONObject().put("id", "node-1").put("title", "定位入口").put("instruction", "找到设置页")
                .put("acceptance", "给出文件与行号").put("model", "").put("effort", ""))
            put(JSONObject().put("id", "node-2").put("title", "改文案").put("instruction", "替换说明")
                .put("acceptance", "界面可见").put("model", "").put("effort", ""))
        })

    private fun chatBody(withPlan: Boolean, status: String = "idle"): JSONObject = JSONObject()
        .put("threadId", "thread-1")
        .put("status", status)
        .put("messages", JSONArray().apply {
            put(JSONObject().put("role", "user").put("text", "把登录页改成分步引导"))
            put(JSONObject().put("role", "assistant").put("text", if (withPlan) "已生成计划" else "请问目标页面是哪一个？"))
        })
        .put("approvals", JSONArray())
        .apply { if (withPlan) put("plan", planJson()) }

    private fun runBody(status: String, nodeStatus: String): JSONObject = JSONObject()
        .put("id", "run-1")
        .put("workflowId", "wf-1")
        .put("status", status)
        .put("goal", "把登录页改成分步引导")
        .put("error", "")
        .put("nodes", JSONArray().apply {
            put(JSONObject().put("nodeId", "node-1").put("ordinal", 1).put("title", "定位入口")
                .put("model", "zcode::ecnu-plus").put("effort", "high").put("status", "completed")
                .put("output", "找到 Settings.kt:42").put("error", "").put("acceptance", "给出文件与行号"))
            put(JSONObject().put("nodeId", "node-2").put("ordinal", 2).put("title", "改文案")
                .put("model", "zcode::ecnu-plus").put("effort", "high").put("status", nodeStatus)
                .put("output", "").put("error", "").put("acceptance", "界面可见"))
        })
        .put("progress", JSONObject().put("done", 1).put("total", 2))
        .put("activeNodeId", if (nodeStatus == "running") "node-2" else "")
        .put("approvals", JSONArray())

    private fun bootstrapBody(workflow: JSONObject?, runs: List<JSONObject> = emptyList()): JSONObject {
        val catalog = JSONObject()
            .put("models", JSONArray().apply {
                put(JSONObject().put("id", "codex::sol").put("label", "Sol").put("harness", "codex")
                    .put("efforts", JSONArray(listOf("low", "high"))).put("defaultEffort", "high"))
                put(JSONObject().put("id", "zcode::ecnu-plus").put("label", "ECNU Plus").put("harness", "zcode")
                    .put("efforts", JSONArray(listOf("low", "high"))).put("defaultEffort", "high"))
            })
            .put("projects", JSONArray().put(JSONObject().put("path", "F:/work/app").put("name", "app")))
            .put("defaults", JSONObject()
                .put("coordinator", JSONObject().put("id", "codex::sol").put("label", "Sol").put("harness", "codex"))
                .put("executor", JSONObject().put("id", "zcode::ecnu-plus").put("label", "ECNU Plus").put("harness", "zcode")))
        return JSONObject(catalog.toString())
            .put("workflows", JSONArray().apply { workflow?.let { put(it) } })
            .put("workflow", workflow ?: JSONObject.NULL)
            .put("runs", JSONArray().apply { runs.forEach { put(it) } })
    }

    @Volatile private var liveSocket: WebSocket? = null

    private fun startGateway(
        studioAvailable: Boolean = true,
        handler: (RecordedRequest, String) -> MockResponse?,
    ): MockWebServer {
        val capabilities = if (studioAvailable) """["local-console-management"]""" else "[]"
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl!!.encodedPath
                val body = request.body.readUtf8()
                if (body.isNotBlank()) bodies += path to body
                if (path == "/health") return json(
                    """{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1,"capabilities":$capabilities}""",
                )
                if (path == "/ws") return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        liveSocket = webSocket
                        webSocket.send("""{"type":"connected","protocolVersion":1,"capabilities":$capabilities}""")
                    }
                })
                if (path == "/api/sidebar" || path == "/api/threads") {
                    return json("""{"threads":[],"projects":[],"allowedProjects":[]}""")
                }
                return handler(request, body) ?: json("{}")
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

    private fun connect() = "http://127.0.0.1:" + 1

    private fun openStudio(vm: NativeViewModel, server: MockWebServer) {
        val address = "http://127.0.0.1:${server.port}"
        mount(vm)
        ui.runOnUiThread { vm.connect(address, "workflow-fixture") }
        ui.waitUntil(15_000) { ui.onAllNodesWithTag("workflowStudio").fetchSemanticsNodes().isNotEmpty() }
    }

    private fun shutdown(vm: NativeViewModel, server: MockWebServer) {
        ui.runOnUiThread { vm.disconnect() }
        server.shutdown()
    }

    @Test fun dotFollowsTheSharedStreamAndSettlesWithoutPolling() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val changes = AtomicInteger()
        val cursors = CopyOnWriteArrayList<String>()
        val server = startGateway { request, _ ->
            val url = request.requestUrl!!
            when (url.encodedPath) {
                "/api/console-management/workflow-studio/dot/open" -> json(workflowBody("[]").toString())
                "/api/console-management/workflow-studio/chat" -> {
                    val step = changes.get()
                    val cursor = url.queryParameter("cursor").orEmpty()
                    cursors.add(cursor)
                    val body = if (cursor == "c$step") JSONObject().put("unchanged", true)
                        else chatBody(false, if (step < 2) "running" else "completed")
                    json(body.put("cursor", "c$step").toString())
                }
                "/api/console-management/workflow-studio/view" ->
                    json(runBody("running", "running").put("runId", "run-1").apply {
                        getJSONArray("nodes").getJSONObject(1).put("threadId", "thread-step")
                        if (changes.get() == 2 && countOf("runs/approve") == 0)
                            put("approvals", JSONArray().put(JSONObject().put("id", "a-1").put("title", "核对步骤")))
                    }.toString())
                "/api/console-management/workflow-studio/runs/approve" -> json("{}")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            ui.setContent {
                MaterialTheme {
                    CompositionLocalProvider(LocalManagementPageActive provides true) {
                        NativeDot(vm, initialTargetWorkflowId = "wf-1", onBack = {}, onOpenWorkflow = {})
                    }
                }
            }
            ui.runOnUiThread { vm.connect("http://127.0.0.1:${server.port}", "workflow-fixture") }
            ui.waitUntil(15_000) { ui.onAllNodesWithTag("dotDelegatedSummary").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("dotChat").performScrollToNode(hasTestTag("dotDelegatedNode:node-2"))
            ui.onNodeWithTag("dotDelegatedNode:node-2").performClick()
            ui.onNodeWithTag("dotDelegatedTransferToChat:node-2").assertDoesNotExist()
            ui.onNodeWithTag("dotChat").performScrollToNode(hasTestTag("dotThinking"))
            changes.set(1)
            repeat(10) { i ->
                liveSocket!!.send("""{"type":"message.delta","threadId":"thread-1","eventId":"msg-$i","text":"x"}""")
            }
            ui.waitUntil(6_000) { "c0" in cursors }
            ui.waitForIdle()
            changes.set(2)
            liveSocket!!.send("""{"type":"turn.completed","threadId":"thread-1","eventId":"done","turnId":"t1"}""")
            ui.waitUntil(6_000) { "c1" in cursors && ui.onAllNodesWithTag("dotThinking").fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithTag("dotInput").assertIsEnabled()
            assertTrue(cursors.toString(), cursors.size <= 5)
            liveSocket!!.send("""{"type":"approval.requested","threadId":"thread-step","approvalId":"a-1","eventId":"approval"}""")
            ui.waitUntil(6_000) { ui.onAllNodesWithText("核对步骤").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("dotChat").performScrollToNode(hasText("允许"))
            ui.onNodeWithText("允许").performClick()
            ui.waitUntil(6_000) { countOf("runs/approve") == 1 }
            val decision = JSONObject(bodyOf("runs/approve")!!)
            assertEquals("run-1", decision.getString("runId"))
            assertEquals("a-1", decision.getString("approvalId"))
            assertEquals("accept", decision.getString("decision"))
        } finally {
            shutdown(vm, server)
        }
    }

    @Test fun firstGenerateSubmitsTheTaskOnceAndPreviewShowsNoRunYet() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val server = startGateway { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/console-management/workflow-studio/bootstrap" -> json(bootstrapBody(null).toString())
                "/api/console-management/workflow-studio/workflows/new" -> json(workflowBody("[]").toString())
                "/api/console-management/workflow-studio/workflows/generate" -> {
                    json("""{"requestId":"wf-gen-1","threadId":"thread-1","state":"starting"}""")
                }
                "/api/console-management/workflow-studio/chat" -> json(chatBody(withPlan = true).toString())
                "/api/console-management/workflow-studio/runs" -> json("""{"runs":[]}""")
                "/api/workflows" -> json("""{"runs":[]}""")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            openStudio(vm, server)
            // 新交互：表单不常驻列表；空列表先走空态引导进独立创作页，任务框才出现。
            ui.onAllNodesWithTag("workflowTask").fetchSemanticsNodes().let {
                assertTrue("creation form must not be resident in the list", it.isEmpty())
            }
            ui.waitUntil(15_000) { ui.onAllNodesWithTag("workflowEmptyNew").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("workflowEmptyNew").performClick()
            ui.waitUntil(15_000) { ui.onAllNodesWithTag("workflowTask").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("workflowTask").performTextInput("把登录页改成分步引导")
            ui.onNodeWithTag("workflowGenerate").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithText("计划预览 · 尚未运行").fetchSemanticsNodes().isNotEmpty() }

            // 生成的来源就是表单里的描述：创建和生成各一次，body 带同一段任务文本。
            val new = JSONObject(bodyOf("workflows/new")!!)
            assertEquals("把登录页改成分步引导", new.getString("goal"))
            assertEquals("F:/work/app", new.getString("projectPath"))
            assertEquals("codex::sol", new.getString("coordinatorModel"))
            assertEquals("zcode::ecnu-plus", new.getString("executorModel"))
            assertEquals(1, countOf("workflows/new"))
            assertEquals(1, countOf("workflows/generate"))
            val generate = JSONObject(bodyOf("workflows/generate")!!)
            assertEquals("wf-1", generate.getString("workflowId"))
            assertTrue("requestId 是稳定的客户端标识", generate.getString("requestId").startsWith("wf-gen-"))
            assertEquals("首轮生成要带上用户描述", "把登录页改成分步引导", generate.getString("text"))

            // 计划预览真实可见；确认前没有任何运行启动。
            ui.onNodeWithText("定位入口").assertExists()
            ui.onNodeWithText("2 步 · 确认后写入工作流，再单独开始执行").assertExists()
            assertEquals(0, countOf("runs/start"))
        } finally {
            shutdown(vm, server)
        }
    }

    @Test fun applyingThePlanStartsExactlyOneRunAndShowsNodeState() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val server = startGateway { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/console-management/workflow-studio/bootstrap" -> json(
                    bootstrapBody(workflowBody("[]").put("coordinator", JSONObject()
                        .put("model", "codex::sol").put("effort", "high").put("threadId", "thread-1"))).toString(),
                )
                "/api/console-management/workflow-studio/chat" -> json(chatBody(withPlan = true).toString())
                "/api/console-management/workflow-studio/runs" -> json("""{"runs":[]}""")
                "/api/console-management/workflow-studio/workflows/apply" -> {
                    json(workflowBody(planJson().getJSONArray("steps").toString()).toString())
                }
                "/api/console-management/workflow-studio/runs/start" -> {
                    startCalls.incrementAndGet()
                    json(runBody("running", "running").toString())
                }
                "/api/console-management/workflow-studio/runs/detail" -> {
                    detailReads.incrementAndGet()
                    json(runBody("running", "running").toString())
                }
                "/api/workflows" -> json("""{"runs":[]}""")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            // 用 workflowId 恢复：模拟从列表进入已有工作流。
            openStudio(vm, server)
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioWorkflowRow").fetchSemanticsNodes().isNotEmpty() }
            // 打开已有流（列表里的第一项），读取它的 chat 计划。
            ui.onNodeWithTag("studioWorkflowRow").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("workflowApply").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("workflowApply").performClick()

            // 确认与应用是两步：应用只写入定义，运行由单独的「开始执行」触发。
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("workflowStart").fetchSemanticsNodes().isNotEmpty() }
            assertEquals("确认不会自动开跑", 0, startCalls.get())
            ui.onNodeWithTag("workflowStart").performClick()

            ui.waitUntil(20_000) { ui.onAllNodesWithText("执行中").fetchSemanticsNodes().isNotEmpty() }
            assertEquals(1, countOf("workflows/apply"))
            assertEquals(1, startCalls.get())
            ui.onNodeWithText("定位入口").assertExists()
            // 轮询按固定间隔发起，等到第一次 runs/detail 读回来再断言。
            ui.waitUntil(20_000) { detailReads.get() >= 1 }
        } finally {
            shutdown(vm, server)
        }
    }

    private fun runWithHandoffsBody(runId: String = "run-1"): JSONObject =
        runBody("completed", "completed").apply {
            put("id", runId)
            put("messages", JSONArray().apply {
                put(JSONObject().put("id", "handoff-node-1-node-2").put("from", "node-1").put("to", "node-2")
                    .put("text", "找到 Settings.kt:42").put("createdAt", "2026-12-01T10:05:00.000Z"))
                put(JSONObject().put("id", "handoff-node-2-node-3").put("from", "node-2").put("to", "node-3")
                    .put("text", "已替换说明").put("createdAt", "2026-12-01T10:09:00.000Z"))
                // 不存在的端点是旧的脏记录：必须被丢弃，不能画出对应的边。
                put(JSONObject().put("id", "handoff-orphan").put("from", "node-1").put("to", "node-9")
                    .put("text", "不存在的步骤").put("createdAt", "2026-12-01T10:10:00.000Z"))
            })
            val nodes = getJSONArray("nodes")!!
            nodes.put(JSONObject().put("nodeId", "node-3").put("ordinal", 3).put("title", "跑测试")
                .put("model", "zcode::ecnu-plus").put("effort", "high").put("status", "completed")
                .put("output", "全部通过").put("error", "").put("acceptance", ""))
            // 混入一个没有任何交接的步骤：它不应出现交接入口。
            nodes.put(JSONObject().put("nodeId", "node-4").put("ordinal", 4).put("title", "写文档")
                .put("model", "zcode::ecnu-plus").put("effort", "high").put("status", "completed")
                .put("output", "已补文档").put("error", "").put("acceptance", ""))
            put("progress", JSONObject().put("done", 4).put("total", 4))
        }

    @Test fun runTrackShowsEngineOrderAndOnlyRealHandoffEntries() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        // Markdown 正文由 AndroidView 承载，不在 Compose 的 Text 语义树里。
        fun bodiesWithText(text: String) = ui.runOnUiThread {
            val found = mutableListOf<android.widget.TextView>()
            fun visit(view: android.view.View) {
                if (view is android.widget.TextView && view.isShown && view.text.toString() == text) found.add(view)
                if (view is android.view.ViewGroup) for (i in 0 until view.childCount) visit(view.getChildAt(i))
            }
            visit(ui.activity.window.decorView)
            found
        }
        val server = startGateway { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/console-management/workflow-studio/bootstrap" -> json(
                    bootstrapBody(workflowBody(planJson().getJSONArray("steps").toString())).toString(),
                )
                "/api/console-management/workflow-studio/chat" -> json(chatBody(withPlan = true).toString())
                "/api/console-management/workflow-studio/runs" -> json(
                    JSONObject().put("runs", JSONArray().put(runBody("completed", "completed"))).toString(),
                )
                "/api/console-management/workflow-studio/runs/detail" -> json(runWithHandoffsBody().toString())
                "/api/workflows" -> json("""{"runs":[]}""")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            openStudio(vm, server)
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioWorkflowRow").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("studioWorkflowRow").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioRunTrack").fetchSemanticsNodes().isNotEmpty() }

            // 单一轨迹：四个节点都在同一条轨道里，顺序与服务端 nodes 一致。
            // studioRunTrack 本身不是滚动容器，滚动由外层 LazyColumn 完成。
            listOf("studioTrackNode:node-1", "studioTrackNode:node-2", "studioTrackNode:node-3", "studioTrackNode:node-4")
                .forEach { ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag(it)) }
            ui.onAllNodesWithTag("studioRunTrack").fetchSemanticsNodes().let {
                assertEquals("single execution track", 1, it.size)
            }
            ui.onAllNodesWithTag("studioTrackDot").fetchSemanticsNodes().let {
                assertEquals("每个节点一个轨道圆点", 4, it.size)
            }
            // 没有消息的步骤不出现交接入口；三条真实消息涉及 node-1/node-2/node-3。
            ui.onNodeWithTag("studioHandoffEntry:node-4").assertDoesNotExist()
            listOf("node-1", "node-2", "node-3").forEach { node ->
                ui.onNodeWithTag("studioHandoffEntry:$node").assertExists()
            }
            // 默认不展开任何步骤内容，也不展开交接面板。
            ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().let {
                assertTrue("no handoff panel before the user opens one", it.isEmpty())
            }
            ui.onAllNodesWithText("验收：给出文件与行号").fetchSemanticsNodes().let {
                assertTrue("collapsed steps must not render their detail", it.isEmpty())
            }
            bodiesWithText("找到 Settings.kt:42").let {
                assertTrue("collapsed handoffs must not render their bodies", it.isEmpty())
            }
            // 不存在的端点从未渲染，顺序线也没有被当成消息。
            bodiesWithText("不存在的步骤").let {
                assertTrue("orphan handoffs must not render", it.isEmpty())
            }

            // 步骤内容与交接是两个互斥交互：先点节点行，只出现步骤详情。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("studioTrackNode:node-1"))
            ui.onNodeWithTag("studioTrackNode:node-1").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { bodiesWithText("找到 Settings.kt:42").isNotEmpty() }
            // 步骤输出里恰好一份，且交接面板没有打开——不重复渲染同一条正文。
            ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().let {
                assertTrue("opening a step must not open the handoff panel", it.isEmpty())
            }
            assertEquals(
                "the handoff body appears once, from the step output only",
                1, bodiesWithText("找到 Settings.kt:42").size,
            )

            // 点 node-2 的消息图标：切换为交接视图，步骤输出随之收起。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("studioHandoffEntry:node-2"))
            ui.onNodeWithTag("studioHandoffEntry:node-2").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().isNotEmpty() }
            // 来源与去向行是带正文的 Row，父列会合并语义，用未合并树定位这一行。
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-1-node-2", useUnmergedTree = true)
                .assertExists()
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-2-node-3", useUnmergedTree = true)
                .assertExists()
            val handoffBounds = ui.onNodeWithTag("studioHandoffMessage:handoff-node-1-node-2")
                .performScrollTo().fetchSemanticsNode().boundsInWindow
            ui.waitUntil(20_000) { bodiesWithText("找到 Settings.kt:42").isNotEmpty() }
            val body = bodiesWithText("找到 Settings.kt:42").single()
            ui.runOnIdle {
                val pos = IntArray(2)
                body.getLocationInWindow(pos)
                assertTrue("正文应在对应交接消息内", pos[1] >= handoffBounds.top - 1 && pos[1] < handoffBounds.bottom)
            }
            // 交接正文只出现一次（这次是面板，不是步骤输出）。
            assertEquals(
                "the handoff body appears once, from the panel only",
                1, bodiesWithText("找到 Settings.kt:42").size,
            )
            // 步骤详情已收起：node-1 的验收文案不再显示。
            ui.onAllNodesWithText("验收：给出文件与行号").fetchSemanticsNodes().let {
                assertTrue("switching to handoffs must close the step detail", it.isEmpty())
            }

            // 按接收步骤筛选：node-2 作为入口，只保留发往「跑测试」的那条。
            ui.onNodeWithTag("studioHandoffFilter:node-3").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { bodiesWithText("已替换说明").isNotEmpty() }
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-2-node-3", useUnmergedTree = true)
                .assertExists()
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-1-node-2", useUnmergedTree = true)
                .assertDoesNotExist()
            bodiesWithText("找到 Settings.kt:42").let {
                assertTrue("filtered-out handoff must disappear", it.isEmpty())
            }

            // 切到另一个节点：交接面板关闭，筛选不带走；节点详情换成新节点。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("studioTrackNode:node-4"))
            ui.onNodeWithTag("studioTrackNode:node-4").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().isEmpty() }
            bodiesWithText("已替换说明").let {
                assertTrue("switching nodes must drop the old filter", it.isEmpty())
            }
            // 再点 node-2 的交接：回到「全部」，不会继承上一次的 node-3 筛选。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("studioHandoffEntry:node-2"))
            ui.onNodeWithTag("studioHandoffEntry:node-2").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-1-node-2", useUnmergedTree = true)
                .assertExists()
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-2-node-3", useUnmergedTree = true)
                .assertExists()

            // 关闭交接：面板消失，正文不残留。
            ui.onNodeWithTag("studioHandoffEntry:node-2").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().isEmpty() }
            bodiesWithText("找到 Settings.kt:42").let {
                assertTrue("closing the panel must remove its bodies", it.isEmpty())
            }
        } finally {
            shutdown(vm, server)
        }
    }

    @Test fun trackExpansionSurvivesPollingOfTheSameRun() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        // 同一条运行先以 running 轮询一次，再以 completed 返回；用户打开的
        // 交接视图必须始终保留，不能因为刷新回到收起状态。
        val detailReads2 = AtomicInteger()
        val server = startGateway { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/console-management/workflow-studio/bootstrap" -> json(
                    bootstrapBody(workflowBody(planJson().getJSONArray("steps").toString())).toString(),
                )
                "/api/console-management/workflow-studio/chat" -> json(chatBody(withPlan = true).toString())
                "/api/console-management/workflow-studio/runs" -> json(
                    JSONObject().put("runs", JSONArray().put(runBody("running", "running"))).toString(),
                )
                "/api/console-management/workflow-studio/runs/detail" -> {
                    val reads = detailReads2.incrementAndGet()
                    json((if (reads < 2) runWithHandoffsBody().put("status", "running")
                    else runWithHandoffsBody()).toString())
                }
                "/api/workflows" -> json("""{"runs":[]}""")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            openStudio(vm, server)
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioWorkflowRow").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("studioWorkflowRow").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffEntry:node-2").fetchSemanticsNodes().isNotEmpty() }
            // LazyColumn 只组合可见项；先滚动到目标并确认在视口内，触摸注入才会落在按钮上。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("studioHandoffEntry:node-2"))
            ui.onNodeWithTag("studioHandoffEntry:node-2").assertIsDisplayed().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioHandoffPanel").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("studioHandoffFilter:node-3").assertIsDisplayed().performClick()
            // 第一次详情是 running，轮询会以 completed 再读一次同一 run-1。等头部
            // 状态真的换成「已完成」，才证明第二次数据已经落到页面，而不是只看计数。
            ui.waitUntil(20_000) { detailReads2.get() >= 2 }
            ui.waitUntil(20_000) { ui.onAllNodesWithText("已完成").fetchSemanticsNodes().isNotEmpty() }
            // 同一条 run 的刷新不能把用户打开的交接和筛选关掉。
            ui.onNodeWithTag("studioHandoffPanel").assertExists()
            ui.onNodeWithTag("studioHandoffFilter:node-3").assertIsDisplayed()
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-2-node-3", useUnmergedTree = true)
                .assertExists()
            ui.onNodeWithTag("studioHandoffRoute:handoff-node-1-node-2", useUnmergedTree = true)
                .assertDoesNotExist()
        } finally {
            shutdown(vm, server)
        }
    }

    @Test fun reopeningAnActiveWorkflowResumesItsExistingRunInsteadOfStartingANewOne() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val server = startGateway { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/console-management/workflow-studio/bootstrap" -> json(
                    bootstrapBody(workflowBody(planJson().getJSONArray("steps").toString())).toString(),
                )
                "/api/console-management/workflow-studio/chat" -> json(chatBody(withPlan = true).toString())
                "/api/console-management/workflow-studio/workflows/generate" ->
                    json("""{"requestId":"wf-gen-1","threadId":"thread-1","state":"starting"}""")
                "/api/console-management/workflow-studio/runs" -> json(
                    JSONObject().put("runs", JSONArray().put(runBody("running", "running"))).toString(),
                )
                "/api/console-management/workflow-studio/runs/detail" -> {
                    detailReads.incrementAndGet()
                    json(runBody("running", "running").toString())
                }
                "/api/workflows" -> json("""{"runs":[]}""")
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            openStudio(vm, server)
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("studioWorkflowRow").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithTag("studioWorkflowRow").performClick()
            // 重新进入已有工作流：直接看到它的运行，而不是再创建一次。
            ui.waitUntil(20_000) { ui.onAllNodesWithText("执行中").fetchSemanticsNodes().isNotEmpty() }
            assertEquals("恢复查看不应新建工作流", 0, countOf("workflows/new"))
            assertEquals("恢复查看不应再次启动", 0, countOf("runs/start"))
            ui.onNodeWithText("改文案").assertExists()
            ui.waitUntil(20_000) { detailReads.get() >= 1 }

            // 已有会话的重新生成只发一次 generate：服务端会把本轮 text 与生成
            // 指令拼在一起，多发的 chat 会让用户看到两轮回复。
            // 这两个控件在 LazyColumn 底部，未滚动前不会组合；先滚容器到节点，
            // 直接对控件 performScrollTo 找不到尚未组合的东西。
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("workflowTask"))
            ui.onNodeWithTag("workflowTask").performTextClearance()
            ui.onNodeWithTag("workflowTask").performTextInput("补充：不要改动后端接口")
            ui.onNodeWithTag("workflowStudio").performScrollToNode(hasTestTag("workflowChat"))
            ui.onNodeWithTag("workflowChat").performClick()
            ui.waitUntil(20_000) { countOf("workflows/generate") >= 1 }
            assertEquals("重新生成只需一次 generate", 1, countOf("workflows/generate"))
            assertEquals("重新生成不应额外发 chat", 0, countOf("workflows/chat"))
            assertEquals(
                "本轮改写文本随 generate 一起提交",
                "补充：不要改动后端接口",
                JSONObject(bodyOf("workflows/generate")!!).getString("text"),
            )
        } finally {
            shutdown(vm, server)
        }
    }

    @Test fun nativeListStillWorksWhenTheStudioCapabilityIsMissing() {
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val server = startGateway(studioAvailable = false) { request, _ ->
            when (request.requestUrl!!.encodedPath) {
                "/api/workflows" -> json(
                    """{"runs":[{"id":"run-native","name":"夜间界面优化","status":"completed","steps":{"done":2,"total":2}}]}""",
                )
                else -> null
            }
        }
        val vm = NativeViewModel(app)
        try {
            val address = "http://127.0.0.1:${server.port}"
            mount(vm)
            ui.runOnUiThread { vm.connect(address, "workflow-fixture") }
            // 没有编排能力时直接落到原生列表，且不显示「全部工作流」筛选。
            ui.waitUntil(15_000) { ui.onAllNodesWithText("夜间界面优化").fetchSemanticsNodes().isNotEmpty() }
            ui.onAllNodesWithText("全部工作流").fetchSemanticsNodes().let { assertTrue("workflow filter hidden", it.isEmpty()) }
            ui.onNodeWithText("已完成").assertExists()
            assertTrue("studio routes never touched", bodies.none { it.first.contains("workflow-studio") })
        } finally {
            shutdown(vm, server)
        }
    }
}
