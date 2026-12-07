package com.localcodex.control

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import okhttp3.*
import okhttp3.mockwebserver.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/** The sidebar must carry only live children under the lazy contract and the
 * archive must be paged on demand. This exercises the real HTTP path, cursor
 * continuation and the ViewModel state instead of only pure helpers. */
@RunWith(AndroidJUnit4::class)
class NativeSubagentHistoryUiTest {
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()
    private val app get()=ApplicationProvider.getApplicationContext<Application>()
    private val server=MockWebServer()
    private val requests=CopyOnWriteArrayList<String>()
    private lateinit var vm:NativeViewModel
    private val historyThreads=ArrayDeque<JSONObject>()
    // The family summary is filtered sidebar data: the menu must not treat a
    // missing or zero count as proof that the archive is empty.
    @Volatile private var summaryByParent=JSONObject().put("main-0",25)
    @Volatile private var includeRunningChild=true
    private lateinit var address:String

    @Before fun setup(){
        app.getSharedPreferences("native",0).edit().clear().commit()
        app.getSharedPreferences("connection",0).edit().clear().commit()
        // The sidebar-open regression starts with the fixture project expanded,
        // exactly as a user who left it open would return to the drawer.
        app.getSharedPreferences("sidebar",0).edit().clear().putBoolean("project:p",true).commit()
        val now="2026-12-01T12:00:00.000Z"
        for(index in 0 until 25){
            historyThreads.add(JSONObject()
                .put("id","done-%02d".format(index))
                .put("title","Finished $index")
                .put("projectPath","X:/fixture")
                .put("status","completed")
                .put("updatedAt","2026-12-01T12:%02d:00.000Z".format(59-index))
                .put("subagent",JSONObject().put("parentThreadId","main-0").put("nickname","Done$index")))
        }
        server.dispatcher=object:okhttp3.mockwebserver.Dispatcher(){
            override fun dispatch(request:RecordedRequest):MockResponse{
                val url=request.requestUrl!!
                val path=url.encodedPath
                requests.add(request.path.orEmpty())
                fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
                if(path=="/ws")return MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                    override fun onOpen(socket:WebSocket,response:Response){socket.send("""{"type":"connected","protocolVersion":1,"capabilities":["thread-subagent-history","thread-sidebar-filters"]}""")}
                })
                if(path=="/health")return json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1,"capabilities":["thread-subagent-history","thread-sidebar-filters"]}""")
                if(path=="/api/models")return json(JSONObject().put("models",JSONArray().put(JSONObject().put("model","codex::default").put("displayName","Codex").put("supportedReasoningEfforts",JSONArray()))).put("backends",JSONArray().put(JSONObject().put("agent","codex").put("available",true).put("installed",true))).toString())
                if(path=="/api/projects"||path=="/api/sidebar")return json("""{"projects":[{"id":"p","name":"Fixture","path":"X:/fixture","trusted":true}],"allowedProjects":[{"id":"p","name":"Fixture","path":"X:/fixture","trusted":true}]}""")
                if(path=="/api/threads"){
                    val subagents=url.queryParameter("subagents")
                    val response=JSONObject()
                    if(subagents=="history"){
                        val limit=url.queryParameter("limit")?.toIntOrNull()?:20
                        val start=url.queryParameter("cursor")?.toIntOrNull()?:0
                        val rows=JSONArray()
                        val end=minOf(historyThreads.size,start+limit)
                        for(index in start until end)rows.put(historyThreads[index])
                        val hasMore=end<historyThreads.size
                        response.put("threads",rows).put("hasMore",hasMore)
                        if(hasMore)response.put("nextCursor",end.toString())
                        return json(response.toString())
                    }
                    if(url.queryParameter("filter")=="unread"){
                        // A real unread row proves the single drawer-open read still lands.
                        val rows=JSONArray().put(JSONObject().put("id","unread-1").put("title","Unread conversation").put("projectPath","X:/fixture").put("status","completed").put("updatedAt",now).put("unread",true).put("completedAt",1_000L))
                        return json(response.put("threads",rows).put("hasMore",false).toString())
                    }
                    if(!url.queryParameter("project").isNullOrBlank()){
                        // A distinct project row separates a cached project page
                        // from the main page when counting requests.
                        val rows=JSONArray().put(JSONObject().put("id","proj-1").put("title","Project conversation").put("projectPath","X:/fixture").put("status","idle").put("updatedAt",now))
                        return json(response.put("threads",rows).put("hasMore",false).toString())
                    }
                    val rows=JSONArray()
                    rows.put(JSONObject().put("id","main-0").put("title","Main conversation").put("projectPath","X:/fixture").put("status","idle").put("updatedAt",now))
                    if(includeRunningChild)rows.put(JSONObject().put("id","run-child").put("title","Running child").put("projectPath","X:/fixture").put("status","running").put("updatedAt",now)
                        .put("subagent",JSONObject().put("parentThreadId","main-0").put("nickname","Run")))
                    response.put("threads",rows).put("hasMore",false)
                        .put("subagentHistory",JSONObject().put("count",25).put("byParent",summaryByParent))
                    return json(response.toString())
                }
                if(path.endsWith("/events"))return json(JSONObject().put("events",JSONArray()).put("status","idle").put("hasMore",false).toString())
                if(path.endsWith("/queue"))return json("""{"messages":[],"canSteer":false}""")
                return json("{}")
            }
        }
        server.start()
        address=server.url("/").toString().trimEnd('/')
        vm=NativeViewModel(app)
        ui.setContent{NativeApp(vm)}
    }
    @After fun teardown(){
        if(::vm.isInitialized)ui.runOnUiThread{vm.disconnect()}
        runCatching{server.shutdown()}
    }
    private fun connect(){
        ui.runOnUiThread{vm.connect(address,"fixture-token")}
        ui.waitUntil(20000){vm.state.connected&&"thread-subagent-history" in vm.state.capabilities&&vm.state.threads.any{it.id=="main-0"}}
    }
    private fun openMain(){
        ui.runOnUiThread{vm.openThread(vm.state.threads.first{it.id=="main-0"})}
        ui.waitUntil(10000){vm.state.threadId=="main-0"&&!vm.state.loadingHistory}
    }
    private fun historyRequests()=requests.filter{it.contains("subagents=history")}

    @Test fun sidebarRequestsLiveScopeAndHistoryPagesOnDemand(){
        connect()
        openMain()
        // 1. The regular refresh advertises the contract and carries live rows
        //    plus the family count, never the archive itself.
        Assert.assertTrue(requests.any{it.startsWith("/api/threads?")&&it.contains("subagents=running")})
        Assert.assertTrue(vm.state.threads.any{it.id=="run-child"})
        Assert.assertTrue(vm.state.threads.none{it.id.startsWith("done-")})
        Assert.assertEquals(25,vm.state.subagentHistoryByParent["main-0"])

        // 2. The dialog fetches a bounded page and continues from the cursor.
        ui.runOnUiThread{vm.openSubagentHistory("main-0")}
        ui.waitUntil(10000){vm.subagentHistory.rows.size==20}
        Assert.assertNotNull(vm.subagentHistory.cursor)
        Assert.assertTrue(vm.subagentHistory.hasMore)
        ui.onNodeWithTag("subagentHistoryDialog").assertIsDisplayed()
        ui.onNodeWithTag("sidebarAgent:done-00").assertIsDisplayed()

        ui.runOnUiThread{vm.loadMoreSubagentHistory()}
        ui.waitUntil(10000){vm.subagentHistory.rows.size==25}
        Assert.assertEquals(25,vm.subagentHistory.rows.map{it.id}.toSet().size)
        Assert.assertFalse(vm.subagentHistory.hasMore)
        Assert.assertEquals(listOf("20"),historyRequests().filter{it.contains("cursor=")}.map{java.net.URLDecoder.decode(it.substringAfter("cursor=").substringBefore("&"),"UTF-8")})
        Assert.assertTrue("history rows never join the sidebar page",vm.state.threads.none{it.id.startsWith("done-")})

        // 3. Opening a finished page row keeps its parent chain reachable.
        ui.runOnUiThread{vm.subagentHistory.rows.firstOrNull{it.id=="done-00"}?.let{row->vm.dismissSubagentHistory();vm.openThread(row)}}
        ui.waitUntil(10000){vm.state.threadId=="done-00"}
        Assert.assertEquals("main-0",conversationParent(vm.state.threads,"done-00")?.id)
    }

    /** No live child and no family summary, yet the archive still has 25 rows:
     * the toolbar robot stays hidden and the overflow menu opens the archive
     * lazily on the first tap only. */
    @Test fun overflowMenuOpensArchiveWhenSummaryHasNoCount(){
        summaryByParent=JSONObject()
        includeRunningChild=false
        connect()
        openMain()
        ui.waitUntil(10000){requests.any{it.contains("subagents=running")}}
        Assert.assertNull(vm.state.subagentHistoryByParent["main-0"])
        Assert.assertEquals(0,historyRequests().size)

        ui.onNodeWithTag("conversationAgentsToggle").assertDoesNotExist()
        ui.onNodeWithContentDescription("会话菜单").performClick()
        val entry=ui.onNodeWithText("已结束子代理")
        entry.assertIsDisplayed()
        ui.onNodeWithText("已结束子代理 · 25").assertDoesNotExist()
        Assert.assertEquals("no history read before the tap",0,historyRequests().size)

        entry.performClick()
        ui.waitUntil(10000){vm.subagentHistory.rows.size==20}
        ui.onNodeWithTag("subagentHistoryDialog").assertIsDisplayed()
        ui.onNodeWithTag("sidebarAgent:done-00").assertIsDisplayed()
        val first=historyRequests().firstOrNull()
        Assert.assertNotNull("history was never requested",first)
        Assert.assertTrue(first!!.contains("parent=main-0"))
        Assert.assertFalse(first.contains("cursor="))
        Assert.assertEquals(20,vm.subagentHistory.rows.size)
        Assert.assertTrue(vm.subagentHistory.hasMore)

        ui.onNodeWithTag("subagentHistoryMore").performClick()
        ui.waitUntil(10000){vm.subagentHistory.rows.size==25}
        Assert.assertEquals(listOf("20"),historyRequests().filter{it.contains("cursor=")}.map{java.net.URLDecoder.decode(it.substringAfter("cursor=").substringBefore("&"),"UTF-8")})
        Assert.assertFalse(vm.subagentHistory.hasMore)
    }

    /** A trusted summary count still labels the entry, and no extra read runs
     * just to draw the menu. */
    @Test fun overflowMenuShowsTrustedCountWithoutPrefetching(){
        connect()
        openMain()
        Assert.assertEquals(25,vm.state.subagentHistoryByParent["main-0"])
        ui.onNodeWithTag("conversationAgentsToggle").assertIsDisplayed()
        Assert.assertEquals(0,historyRequests().size)

        ui.onNodeWithContentDescription("会话菜单").performClick()
        ui.onNodeWithText("已结束子代理 · 25").assertIsDisplayed()
        Assert.assertEquals("no history read before choosing the entry",0,historyRequests().size)
    }

    /** One drawer open must not re-read what the fifteen-second window and the
     * project page cache already hold: one unread page, one project page, and
     * no forced main-list read inside the freshness window. */
    @Test fun openingDrawerReusesFreshListsAndCachedProjectPage(){
        connect()
        val mainBefore=mainThreadRequests().size
        val unreadBefore=unreadRequests().size
        val projectBefore=projectRequests().size
        val expandedBefore=vm.state.projectThreads.size
        ui.onNodeWithContentDescription("展开侧栏").performClick()
        ui.waitUntil(10000){vm.state.unreadThreads.any{it.id=="unread-1"}}
        ui.waitUntil(10000){vm.state.projectThreads["codex:x:/fixture"]?.loaded==true}
        ui.waitForIdle()
        val firstOpenMain=mainThreadRequests().size-mainBefore
        val firstOpenUnread=unreadRequests().size-unreadBefore
        val firstOpenProject=projectRequests().size-projectBefore
        android.util.Log.i("SidebarOpenRegression","open#1 main=$firstOpenMain unread=$firstOpenUnread project=$firstOpenProject")
        Assert.assertEquals("one drawer open reads unread once",1,firstOpenUnread)
        Assert.assertEquals("one drawer open reads the expanded project once",1,firstOpenProject)
        Assert.assertEquals("a fresh main list stays on the 15s window",0,firstOpenMain)
        Assert.assertEquals("project cache was not preloaded",0,expandedBefore)
        // Rows from the single read stay visible; nothing was cleared by the open.
        ui.onNodeWithTag("sidebarList").performScrollToNode(hasTestTag("threadRow:main-0"))
        ui.onNodeWithTag("threadRow:main-0").assertIsDisplayed()
        Assert.assertTrue("unread row loaded by the open",vm.state.unreadThreads.any{it.id=="unread-1"})
        Assert.assertTrue("project page loaded by the open",vm.state.projectThreads["codex:x:/fixture"]?.rows.orEmpty().any{it.id=="proj-1"})

        // Re-entering the drawer reuses the project page cache inside 30s.
        val projectAfterFirstOpen=projectRequests().size
        val mainAfterFirstOpen=mainThreadRequests().size
        val unreadAfterFirstOpen=unreadRequests().size
        ui.onNodeWithContentDescription("收起侧栏").performClick()
        ui.waitForIdle()
        ui.onNodeWithContentDescription("展开侧栏").performClick()
        ui.waitUntil(10000){vm.state.loadingUnreadThreads==false&&vm.state.unreadThreads.isNotEmpty()}
        ui.waitForIdle()
        Assert.assertEquals("re-entering must reuse the cached project page",projectAfterFirstOpen,projectRequests().size)
        Assert.assertTrue("cached project rows still render",vm.state.projectThreads["codex:x:/fixture"]?.rows.orEmpty().any{it.id=="proj-1"})
        android.util.Log.i("SidebarOpenRegression","open#2 main=${mainThreadRequests().size-mainAfterFirstOpen} unread=${unreadRequests().size-unreadAfterFirstOpen} project=${projectRequests().size-projectAfterFirstOpen}")
    }
    private fun mainThreadRequests()=requests.filter{it.startsWith("/api/threads?")&&!it.contains("subagents=history")&&!it.contains("filter=unread")&&!it.contains("project=")}
    private fun unreadRequests()=requests.filter{it.contains("filter=unread")}
    private fun projectRequests()=requests.filter{it.contains("project=")}
}
