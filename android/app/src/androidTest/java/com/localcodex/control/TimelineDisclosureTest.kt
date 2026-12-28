package com.localcodex.control

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.material.MaterialTheme
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class TimelineDisclosureTest {
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()

    @Test fun queuedZcodeMessageCanBeSentNowWithoutResubmittingAttachments(){
        val app=ApplicationProvider.getApplicationContext<Application>()
        Assume.assumeTrue(app.packageName.endsWith(".remotecheck"))
        val threadId="zcode-queued-send-now-fixture"
        val sends=AtomicInteger()
        val sendBody=AtomicReference<String>()
        MockWebServer().use{server->
            server.dispatcher=object:Dispatcher(){
                override fun dispatch(request:RecordedRequest):MockResponse{
                    fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
                    return when(request.requestUrl!!.encodedPath){
                        "/health"->json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1}""")
                        "/ws"->MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                            override fun onOpen(webSocket:WebSocket,response:Response){webSocket.send("""{"type":"connected"}""")}
                        })
                        "/api/threads"->json("""{"threads":[{"id":"$threadId","title":"待发消息","harness":"zcode","status":"running"}]}""")
                        "/api/threads/$threadId/events"->{
                            val pending=sends.get()==0
                            val status=if(pending)""""status":"queued","canSendNow":true,""" else ""
                            json("""{"status":"running","events":[{"type":"user.message","threadId":"$threadId","requestId":"original","eventId":"history:queued","text":"带附件的消息",${status}"files":[{"id":"file","name":"attachment.txt","mime":"text/plain","size":17}]}]}""")
                        }
                        "/api/threads/$threadId/queue/original/send-now"->{
                            if(request.method!="POST")return MockResponse().setResponseCode(405)
                            sendBody.set(request.body.readUtf8());sends.incrementAndGet()
                            json("""{"delivery":"sent"}""")
                        }
                        "/api/threads/$threadId/queue"->json("""{"messages":[],"drafts":[]}""")
                        "/api/approvals"->json("""{"approvals":[]}""")
                        else->json("{}")
                    }
                }
            }
            server.start()
            val address=server.url("/").toString().trimEnd('/')
            val vm=NativeViewModel(app)
            try{
                ui.setContent{NativeApp(vm)}
                ui.runOnUiThread{vm.connect(address,"fixture")}
                ui.waitUntil(20000){vm.state.connected&&vm.state.threads.any{it.id==threadId}}
                ui.runOnUiThread{vm.openThread(vm.state.threads.first{it.id==threadId})}
                ui.waitUntil(10000){vm.state.events.any{it.requestId=="original"&&it.canSendNow}}
                ui.onNodeWithTag("messages").performScrollToNode(hasTestTag("queuedSendNow"))
                ui.onNodeWithTag("queuedSendNow").performClick()
                ui.onNodeWithText("结束当前回复并发送？").assertIsDisplayed()
                assertEquals(0,sends.get())
                ui.onNode(hasText("立即发送") and hasAnyAncestor(isDialog())).performClick()
                ui.waitUntil(10000){sends.get()==1&&vm.state.events.none{it.requestId=="original"&&it.canSendNow}}
                ui.onNodeWithTag("queuedSendNow").assertDoesNotExist()
                assertTrue(sendBody.get().let{it.isBlank()||it=="{}"})
                assertEquals("attachment.txt",vm.state.events.first{it.requestId=="original"}.uploads.single().name)
            }finally{ui.runOnUiThread{vm.disconnect()}}
        }
    }

    @Test fun agyDesktopLateModelReportPreservesManualSelection(){
        val app=ApplicationProvider.getApplicationContext<Application>()
        Assume.assumeTrue(app.packageName.endsWith(".remotecheck"))
        val thread="antigravity-model-"+System.nanoTime()
        val helium="antigravity::desktop/gemini-4-helium"
        val hydrogen="antigravity::desktop/gemini-4-hydrogen"
        val catalog=listOf(hydrogen,helium).joinToString(","){id->
            """{"model":"$id","displayName":"$id","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]}"""
        }
        val socket=AtomicReference<WebSocket>()
        MockWebServer().use{server->
            server.dispatcher=object:Dispatcher(){
                override fun dispatch(request:RecordedRequest):MockResponse{
                    fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
                    return when(request.requestUrl!!.encodedPath){
                        "/health"->json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1}""")
                        "/ws"->MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                            override fun onOpen(webSocket:WebSocket,response:Response){socket.set(webSocket);webSocket.send("""{"type":"connected"}""")}
                        })
                        "/api/models"->json("""{"models":[$catalog]}""")
                        "/api/threads"->json("""{"threads":[{"id":"$thread","title":"AGY","harness":"agy-desktop","status":"idle"}]}""")
                        "/api/threads/$thread/events"->json("""{"status":"idle","settings":{"model":"antigravity::desktop/gemini-hydrogen","effort":"medium"},"events":[]}""")
                        "/api/approvals"->json("""{"approvals":[]}""")
                        else->json("{}")
                    }
                }
            }
            server.start()
            val vm=NativeViewModel(app)
            try{
                val address=server.url("/").toString().trimEnd('/')
                ui.runOnUiThread{vm.connect(address,"fixture")}
                ui.waitUntil(20000){vm.state.connected&&vm.state.threads.any{it.id==thread}&&vm.state.models.any{it.id==helium}&&socket.get()!=null}
                ui.runOnUiThread{vm.openThread(vm.state.threads.first{it.id==thread})}
                ui.waitUntil(10000){!vm.state.loadingHistory&&vm.state.model==hydrogen}
                ui.runOnUiThread{vm.chooseModel(helium);vm.effort("high")}
                socket.get().send("""{"type":"model.changed","threadId":"$thread","eventId":"late","fromModel":"antigravity::desktop/gemini-hydrogen","toModel":"$hydrogen","toEffort":"medium"}""")
                socket.get().send("""{"type":"thread.title.updated","threadId":"$thread","title":"received"}""")
                ui.waitUntil(10000){vm.state.threads.any{it.id==thread&&it.title=="received"}}
                assertEquals(helium,vm.state.model)
                assertEquals("high",vm.state.effort)
            }finally{ui.runOnUiThread{vm.disconnect()}}
        }
    }

    @Test fun desktopTaskStatusStaysVisibleAfterAReplyUntilNativeWorkEnds(){
        val app=ApplicationProvider.getApplicationContext<Application>()
        Assume.assumeTrue(app.packageName.endsWith(".remotecheck"))
        val threadId="antigravity-task-fixture"
        val runningTasks=AtomicInteger(1)
        val socket=AtomicReference<WebSocket>()
        MockWebServer().use{server->
            server.dispatcher=object:Dispatcher(){
                override fun dispatch(request:RecordedRequest):MockResponse{
                    fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
                    return when(request.requestUrl!!.encodedPath){
                        "/health"->json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1}""")
                        "/ws"->MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                            override fun onOpen(webSocket:WebSocket,response:Response){socket.set(webSocket);webSocket.send("""{"type":"connected"}""")}
                        })
                        "/api/threads"->json("""{"threads":[{"id":"$threadId","title":"桌面任务","harness":"agy-desktop","status":"idle"}]}""")
                        "/api/threads/$threadId/events"->json("""{"status":"idle","runningTasks":${runningTasks.get()},"events":[{"type":"message.delta","threadId":"$threadId","turnId":"turn","itemId":"reply","eventId":"history:reply","phase":"final_answer","text":"已输出一段回复。"}]}""")
                        "/api/approvals"->json("""{"approvals":[]}""")
                        else->json("{}")
                    }
                }
            }
            server.start()
            val address=server.url("/").toString().trimEnd('/')
            val vm=NativeViewModel(app)
            try{
                ui.setContent{NativeApp(vm)}
                ui.runOnUiThread{vm.connect(address,"fixture")}
                ui.waitUntil(20000){vm.state.connected&&vm.state.threads.any{it.id==threadId}&&socket.get()!=null}
                ui.runOnUiThread{vm.openThread(vm.state.threads.first{it.id==threadId})}
                ui.waitUntil(10000){vm.desktopRunningTaskCount()==1&&!vm.state.loadingHistory}
                ui.onNodeWithTag("messages").performScrollToNode(hasTestTag("desktopRunningTasks"))
                ui.onNodeWithText("1 个任务运行中").assertIsDisplayed()
                assertFalse(vm.state.running)
                runningTasks.set(0)
                socket.get().send("""{"type":"thread.history.changed","threadId":"$threadId"}""")
                ui.waitUntil(10000){vm.desktopRunningTaskCount()==0}
                ui.onNodeWithTag("desktopRunningTasks").assertDoesNotExist()
            }finally{ui.runOnUiThread{vm.disconnect()}}
        }
    }

    @Test fun piTextStaysVisibleBeforeToolsAndAfterCompletion(){
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val thread="pi-middle-ui"
        val raw="Let me inspect the PANEL_PRESENT geometry before running the tool."
        val initial=listOf(ChatEvent("turn.started",thread,eventId="start",turnId="one"),
            ChatEvent("message.delta",thread,eventId="middle",turnId="one",itemId="m",text=raw),
            ChatEvent("tool.started",thread,eventId="tool",turnId="one",itemId="call",title="PowerShell",command="inspect"))
        val events=mutableStateOf(initial.take(2))
        ui.setContent{MaterialTheme{Column{nativeTimeline(events.value,thread,running=true).forEach{NativeTimelineBlock(vm,it,{})}}}}
        fun rawIsVisible(){androidx.test.espresso.Espresso.onView(androidx.test.espresso.matcher.ViewMatchers.withText(raw))
            .check(androidx.test.espresso.assertion.ViewAssertions.matches(androidx.test.espresso.matcher.ViewMatchers.isDisplayed()))}
        rawIsVisible()
        ui.runOnIdle{events.value=initial}
        rawIsVisible()
        ui.runOnIdle{events.value=initial+ChatEvent("message.delta",thread,eventId="final",turnId="one",itemId="f",text="已完成检查。",phase="final_answer")}
        androidx.test.espresso.Espresso.onView(androidx.test.espresso.matcher.ViewMatchers.withText("已完成检查。"))
            .check(androidx.test.espresso.assertion.ViewAssertions.matches(androidx.test.espresso.matcher.ViewMatchers.isDisplayed()))
        rawIsVisible()
        ui.runOnIdle{events.value=events.value+ChatEvent("turn.completed",thread,eventId="end",turnId="one",status="completed")}
        rawIsVisible()
        captureDetail("pi-native-text-visible.png")
    }

    @Test fun reasoningChunksRenderInlineWithTheWholeBody(){
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val first=ChatEvent(type="reasoning.summary",threadId="thinking-ui",turnId="one",eventId="r1",itemId="thinking",text="VM")
        val events=listOf(first,first.copy(eventId="r2",text=" 构建检查\n\n正文完整保留。"))
        val blocks=nativeTimeline(events,"thinking-ui")
        ui.setContent{MaterialTheme{Column{blocks.forEach{NativeTimelineBlock(vm,it,{})}}}}
        ui.onNodeWithTag("processToggle:${blocks.first{it.children.isNotEmpty()}.key}").assertDoesNotExist()
        ui.onNodeWithText("VM",substring=false).assertDoesNotExist()
        // 单段思考没有折叠标题：正文直接可读，且分段 chunk 拼成一段完整正文。
        ui.onAllNodesWithTag("activityGroupHeader").assertCountEquals(0)
        ui.onNodeWithTag("activityReasoningBody").assertIsDisplayed()
        ui.waitUntil(timeoutMillis=5000){
            runCatching{
                androidx.test.espresso.Espresso.onView(org.hamcrest.Matchers.allOf(
                    androidx.test.espresso.matcher.ViewMatchers.withSubstring("VM 构建检查"),
                    androidx.test.espresso.matcher.ViewMatchers.withSubstring("正文完整保留。")))
                    .check(androidx.test.espresso.assertion.ViewAssertions.matches(androidx.test.espresso.matcher.ViewMatchers.isDisplayed()))
            }.isSuccess
        }
        // uiAutomation.takeScreenshot() 在这台模拟器上整屏回白，改从已布局的测试根窗口取像素。
        ui.waitForIdle()
        val shot=ui.onRoot().captureToImage().asAndroidBitmap()
        try{
            java.io.File(ui.activity.getExternalFilesDir(null),"reasoning-complete-body.png").outputStream().use{shot.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it)}
        }finally{shot.recycle()}
        // 没有可点的标题，正文不会因为点击而消失。
        ui.onNodeWithTag("activityReasoningBody").assertIsDisplayed()
    }

    private fun captureDetail(name:String){
        ui.waitForIdle()
        val image=androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
        try{java.io.File(ui.activity.getExternalFilesDir(null),name).outputStream().use{image.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it)}}finally{image.recycle()}
    }

    @Test fun completedReplyMenuSurvivesLateStatusAndANewRunningTurn(){
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val end=java.time.LocalDate.now().atTime(14,5,10).atZone(java.time.ZoneId.systemDefault()).toInstant().toString()
        val closed=listOf(
            ChatEvent(type="user.message",threadId="end-check",eventId="u1",text="First"),
            ChatEvent(type="turn.started",threadId="end-check",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="end-check",eventId="a1",turnId="one",text="Finished",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="end-check",eventId="e1",turnId="one",status="completed",createdAt=end))
        val events=mutableStateOf(closed)
        val running=mutableStateOf(false)
        ui.setContent{MaterialTheme{Column{
            nativeTimeline(events.value,"end-check",running=running.value).forEach{NativeTimelineBlock(vm,it,{})}
        }}}
        fun checkReceipt(screenshot:String=""){
            ui.onAllNodesWithContentDescription("复制回复").assertCountEquals(1)
            ui.onNodeWithContentDescription("回复菜单").performClick()
            ui.onNodeWithText("结束于 今天 14:05:10").assertIsDisplayed()
            if(screenshot.isNotBlank()){
                ui.waitForIdle()
                val image=androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
                try{java.io.File(ui.activity.getExternalFilesDir(null),screenshot).outputStream().use{image.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it)}}finally{image.recycle()}
            }
            ui.onNodeWithContentDescription("关闭回复菜单").performClick()
        }
        checkReceipt("end-receipt-before-send.png")
        ui.runOnIdle{events.value=closed+ChatEvent(type="model.changed",threadId="end-check",eventId="model",fromModel="old",toModel="new")}
        checkReceipt()
        ui.runOnIdle{
            running.value=true
            events.value=events.value+listOf(
                ChatEvent(type="turn.started",threadId="end-check",eventId="s2",turnId="two"),
                ChatEvent(type="user.message",threadId="end-check",eventId="u2",turnId="two",text="Continue"),
                ChatEvent(type="message.delta",threadId="end-check",eventId="a2",turnId="two",text="Working",phase="commentary"))
        }
        checkReceipt("end-receipt-after-send.png")
    }

    @Test fun compactionSummaryStartsCollapsedAndSurvivesNotificationRefresh(){
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val events=mutableStateOf(listOf(
            ChatEvent(type="message.delta",threadId="compaction",itemId="handoff",text="压缩摘要内容"),
            ChatEvent(type="context.compaction",threadId="compaction",eventId="history:compact",itemId="compact",status="ok",text="压缩摘要内容")))
        ui.setContent{MaterialTheme{Column{nativeTimeline(events.value,"compaction").forEach{NativeTimelineBlock(vm,it,{})}}}}
        ui.onNodeWithTag("contextCompactionSummary").assertDoesNotExist()
        ui.onNodeWithTag("contextCompaction").performClick()
        ui.onNodeWithTag("contextCompactionSummary").assertIsDisplayed()
        ui.runOnIdle{events.value=events.value+events.value.last().copy(eventId="live:compact",text="")}
        ui.onNodeWithTag("contextCompactionSummary").assertIsDisplayed()
        ui.onNodeWithTag("contextCompaction").performClick()
        ui.onNodeWithTag("contextCompactionSummary").assertDoesNotExist()
    }

    @Test fun terminalProcessCollapsesInPlaceAndKeepsItsEndTime() {
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val status=mutableStateOf("")
        val thread=mutableStateOf("completed")
        val ended=java.time.LocalDate.now().atTime(14,5,10).atZone(java.time.ZoneId.systemDefault()).toInstant()
        ui.setContent { MaterialTheme { Column {
            val id=thread.value
            val events=listOf(
                ChatEvent(type="turn.started",threadId=id,eventId="start",createdAt=ended.minusSeconds(5).toString()),
                ChatEvent(type="tool.completed",threadId=id,eventId="tool",itemId="command",title="运行命令",text="检查完成"),
                ChatEvent(type="message.delta",threadId=id,eventId="answer",text="本轮结果 $id")
            )+if(status.value.isBlank())emptyList() else listOf(ChatEvent(type="turn.completed",threadId=id,eventId="end",status=status.value,createdAt=ended.toString()))
            nativeTimeline(events,id,running=status.value.isBlank()).forEach { block ->
                Box(Modifier.testTag("row:${block.event.type}")){NativeTimelineBlock(vm,block,{})}
            }
        } } }
        for(terminal in listOf("completed","interrupted","error")) {
            ui.runOnIdle { thread.value=terminal;status.value="" }
            ui.onNodeWithText("正在处理").assertDoesNotExist()
            ui.onNodeWithContentDescription("展开详情").assertDoesNotExist()
            ui.onNodeWithTag("activityGroupHeader").assertIsDisplayed()
            ui.runOnIdle { status.value=terminal }
            ui.onNodeWithContentDescription("展开详情").assertDoesNotExist()
            ui.onNodeWithContentDescription("收起详情").assertDoesNotExist()
            val header=ui.onNodeWithTag("activityGroupHeader").fetchSemanticsNode().boundsInRoot
            androidx.test.espresso.Espresso.onView(androidx.test.espresso.matcher.ViewMatchers.withText("本轮结果 $terminal"))
                .check(androidx.test.espresso.assertion.ViewAssertions.matches(androidx.test.espresso.matcher.ViewMatchers.isDisplayed()))
            val reply=ui.onNodeWithTag("row:message.delta").fetchSemanticsNode().boundsInRoot
            assertTrue("过程入口应在本轮正文前",header.bottom<=reply.top)
            ui.onNodeWithText("处理过程",substring=true).assertDoesNotExist()
            ui.onNodeWithContentDescription("回复菜单").performClick()
            ui.onNodeWithText("结束于 今天 14:05:10").assertIsDisplayed()
            ui.onNodeWithText("未记录",substring=true).assertDoesNotExist()
            ui.onNodeWithContentDescription("关闭回复菜单").performClick()
        }
    }

    @Test fun processSegmentsStayBetweenMessagesAndFoldIndependently() {
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="message.delta",threadId="segments",itemId="intro",text="先读取配置"),
            ChatEvent(type="tool.completed",threadId="segments",itemId="read",title="读取配置"),
            ChatEvent(type="message.delta",threadId="segments",itemId="progress",text="继续验证"),
            ChatEvent(type="tool.completed",threadId="segments",itemId="check",title="验证结果"),
            ChatEvent(type="message.delta",threadId="segments",itemId="answer",text="全部完成"),
            ChatEvent(type="turn.completed",threadId="segments",status="completed")),"segments")
        ui.setContent { MaterialTheme { Column {
            blocks.forEach { block -> Box(Modifier.testTag("segmentRow:${block.key}")){NativeTimelineBlock(vm,block,{})} }
        } } }
        fun row(index:Int)=ui.onNodeWithTag("segmentRow:${blocks[index].key}").fetchSemanticsNode().boundsInRoot
        for(index in 0 until blocks.lastIndex)assertTrue("正文和过程应按发生顺序显示",row(index).bottom<=row(index+1).top)
        assertEquals(listOf("全部完成"),blocks.filter{it.event.type=="message.delta"}.map{it.event.text})
        val outer=ui.onNodeWithTag("processToggle:${blocks[0].key}")
        ui.onAllNodesWithContentDescription("展开详情").assertCountEquals(1)
        ui.onNodeWithText("先读取配置").assertDoesNotExist()
        ui.onAllNodesWithTag("activityGroupHeader").assertCountEquals(0)
        outer.performClick()
        fun nativeTextBounds(text:String):android.graphics.Rect{
            val bounds=android.graphics.Rect()
            androidx.test.espresso.Espresso.onView(androidx.test.espresso.matcher.ViewMatchers.withText(text))
                .check(androidx.test.espresso.assertion.ViewAssertions.matches(androidx.test.espresso.matcher.ViewMatchers.isDisplayed()))
                .check{view,error->
                    if(error!=null)throw error
                    val origin=IntArray(2);val position=IntArray(2)
                    ui.activity.findViewById<android.view.View>(android.R.id.content).getLocationOnScreen(origin)
                    view.getLocationOnScreen(position)
                    bounds.set(position[0]-origin[0],position[1]-origin[1],position[0]-origin[0]+view.width,position[1]-origin[1]+view.height)
                }
            return bounds
        }
        val intro=nativeTextBounds("先读取配置")
        val progress=nativeTextBounds("继续验证")
        ui.onAllNodesWithTag("activityGroupHeader").assertCountEquals(2)
        ui.onAllNodesWithTag("activityDetail").assertCountEquals(0)
        val headers=ui.onAllNodesWithTag("activityGroupHeader").fetchSemanticsNodes()
        assertTrue(intro.bottom<=headers[0].boundsInRoot.top&&headers[0].boundsInRoot.bottom<=progress.top&&progress.bottom<=headers[1].boundsInRoot.top)
        ui.onAllNodesWithTag("activityGroupHeader")[0].performClick()
        ui.onNodeWithText("读取配置").assertIsDisplayed()
        ui.onNodeWithText("验证结果").assertDoesNotExist()
        ui.onAllNodesWithTag("activityGroupHeader")[1].performClick()
        ui.onNodeWithText("验证结果").assertIsDisplayed()
        ui.onAllNodesWithTag("activityGroupHeader")[0].performClick()
        ui.onNodeWithText("读取配置").assertDoesNotExist()
        ui.onNodeWithText("验证结果").assertIsDisplayed()
        outer.performClick()
        ui.onAllNodesWithTag("activityGroupHeader").assertCountEquals(0)
        nativeTextBounds("全部完成")
    }

    @Test fun expandedTurnSurvivesNewMessageAndRowRecreation() {
        val vm=NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val visible=mutableStateOf(true)
        val appended=mutableStateOf(false)
        var reading=false
        val child=NativeBlock("summary",ChatEvent(type="context.compaction",threadId="a",eventId="summary",status="completed"))
        val turn=NativeBlock("completed:summary",ChatEvent(type="process.completed",threadId="a",title="用时 5秒"),children=listOf(child))
        ui.setContent { MaterialTheme { Column {
            if(visible.value)NativeTimelineBlock(vm,turn,{}, {reading=true})
            if(appended.value)NativeTimelineBlock(vm,NativeBlock("new",ChatEvent(type="user.message",threadId="a",eventId="new",text="新发的消息")),{})
        } } }
        ui.onNodeWithText("用时 5秒").performClick()
        ui.onNodeWithText("上下文已自动压缩").assertIsDisplayed()
        ui.runOnIdle { assertTrue(reading); appended.value=true }
        ui.onNodeWithText("上下文已自动压缩").assertIsDisplayed()
        ui.runOnIdle { visible.value=false }
        ui.onNodeWithText("上下文已自动压缩").assertDoesNotExist()
        ui.runOnIdle { visible.value=true }
        ui.onNodeWithText("上下文已自动压缩").assertIsDisplayed()
        ui.onNodeWithText("用时 5秒").performClick()
        ui.runOnIdle { visible.value=false }
        ui.runOnIdle { visible.value=true }
        ui.onNodeWithText("上下文已自动压缩").assertDoesNotExist()
        assertFalse(vm.timelineDisclosure("b","turn","completed:summary").value)
    }

    @Test fun editActivityShowsStructuredDiffInSheetAndInline() {
        val vm = NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val patch = """
            *** Begin Patch
            *** Update File: src/Demo.kt
            @@ -1,2 +1,2 @@
            -val oldFlag = false
            +val newFlag = true
             val keep = 1
            *** End Patch
        """.trimIndent()
        val piEditArgs = """{"path":"src/PiNote.kt","edits":[{"oldText":"val before = 1","newText":"val after = 2"}]}"""
        val events = listOf(
            ChatEvent(
                type = "file.changed",
                threadId = "edit-ui",
                eventId = "fc-1",
                itemId = "fc-1",
                title = "应用补丁",
                files = listOf("src/Demo.kt"),
                fileChanges = listOf(NativeFileChange("src/Demo.kt", added = 1, removed = 1)),
                diff = patch,
            ),
            ChatEvent(
                type = "tool.started",
                threadId = "edit-ui",
                eventId = "pe-1",
                itemId = "pe-1",
                toolName = "edit",
                title = "编辑文件",
                command = piEditArgs,
                detail = piEditArgs,
                files = listOf("src/PiNote.kt"),
            ),
            ChatEvent(
                type = "tool.completed",
                threadId = "edit-ui",
                eventId = "pe-2",
                itemId = "pe-1",
                toolName = "edit",
                status = "ok",
            ),
        )
        val blocks = nativeTimeline(events, "edit-ui", running = false)
        ui.setContent {
            MaterialTheme {
                Column {
                    blocks.forEach { NativeTimelineBlock(vm, it, {}) }
                }
            }
        }
        ui.onNodeWithTag("activityGroupHeader").performClick()
        captureDetail("operation-edit-expanded.png")
        ui.onNodeWithText("编辑 · Demo.kt").assertIsDisplayed()
        ui.onNodeWithText("编辑 · PiNote.kt").assertIsDisplayed()

        // Inline Pi edit expansion shows structured diff instead of raw JSON
        ui.onNodeWithText("编辑 · PiNote.kt").performClick()
        ui.waitUntil(timeoutMillis = 3000) {
            ui.onAllNodesWithTag("activityEditDetail").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithText("val after = 2", substring = true).assertIsDisplayed()
        ui.onAllNodesWithTag("activityRawBody").assertCountEquals(0)

        // isChange row opens bottom sheet wired to structured edit view
        ui.onNodeWithTag("activityChange").performClick()
        ui.waitUntil(timeoutMillis = 3000) {
            ui.onAllNodesWithText("val newFlag = true", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithText("val newFlag = true", substring = true).assertIsDisplayed()
        ui.onAllNodesWithTag("activityRawBody").assertCountEquals(0)
        captureDetail("operation-edit-structured.png")
    }

    @Test fun subagentActivityShowsResultAndHidesRawDetailsByDefault() {
        val vm = NativeViewModel(ApplicationProvider.getApplicationContext<Application>())
        val innerJson = """{"status":"completed","model":"gpt-5.4","effort":"high","threadId":"11111111-2222-3333-4444-555555555555","parentThreadId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","result":"已完成边界检查"}"""
        val mcpOutput = org.json.JSONObject().put(
            "content",
            org.json.JSONArray().put(
                org.json.JSONObject().put("type", "text").put("text", innerJson)
            ),
        ).toString()
        val inputJson = """{"role":"代码审查","description":"排查编辑页性能","model":"gpt-5.4","effort":"high"}"""
        val events = listOf(
            ChatEvent(
                type = "subagent.completed",
                threadId = "sub-ui",
                eventId = "sub-1",
                itemId = "sub-1",
                title = "子代理",
                command = inputJson,
                detail = mcpOutput,
                status = "ok",
            ),
        )
        val blocks = nativeTimeline(events, "sub-ui", running = false)
        ui.setContent {
            MaterialTheme {
                Column {
                    blocks.forEach { NativeTimelineBlock(vm, it, {}) }
                }
            }
        }
        ui.onNodeWithTag("activityGroupHeader").performClick()
        ui.waitUntil(timeoutMillis = 3000) {
            ui.onAllNodesWithTag("activitySubagentDetail").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithTag("activitySubagentResult").assertIsDisplayed()
        ui.onNodeWithText("已完成边界检查", substring = true).assertIsDisplayed()
        ui.onNodeWithText("查看子会话").assertIsDisplayed()
        ui.onAllNodesWithTag("activityRawBody").assertCountEquals(0)
        captureDetail("operation-subagent-readable.png")

        ui.onNodeWithTag("activityRawToggle").performClick()
        ui.onNodeWithTag("activityRawBody").assertIsDisplayed()
    }

    @Test fun mainChatShowsOneChecklistThroughTurnCompletionAndTheNextPlanlessTurn(){
        // This has to go through the real main-chat LazyColumn: the card is
        // attached to the completed turn's top-level block, and that row used to
        // render only the process header, so the old unit-level checks passed
        // while the card disappeared from the transcript.
        val app=ApplicationProvider.getApplicationContext<Application>()
        Assume.assumeTrue("在隔离测试包里运行，不触碰已安装应用的数据",app.packageName.endsWith(".remotecheck"))
        app.getSharedPreferences("native",0).edit().clear().commit()
        app.getSharedPreferences("connection",0).edit().clear().commit()
        val server=MockWebServer()
        val sockets=CopyOnWriteArrayList<WebSocket>()
        val status=AtomicReference("running")
        val history=JSONArray()
            .put(JSONObject().put("type","user.message").put("threadId","t").put("eventId","u1").put("itemId","u1")
                .put("text","按计划修好清单").put("createdAt","2026-12-03T10:00:00.000Z"))
            .put(JSONObject().put("type","turn.started").put("threadId","t").put("eventId","s1").put("turnId","t1")
                .put("createdAt","2026-12-03T10:00:00.500Z"))
        server.dispatcher=object:Dispatcher(){
            override fun dispatch(request:RecordedRequest):MockResponse{
                fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
                return when(val path=request.requestUrl!!.encodedPath){
                    "/health"->json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1}""")
                    "/ws"->MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                        override fun onOpen(socket:WebSocket,response:Response){sockets.add(socket)}
                        override fun onClosing(socket:WebSocket,code:Int,reason:String){socket.close(code,reason)}
                    })
                    "/api/projects","/api/sidebar"->json("""{"projects":[],"allowedProjects":[]}""")
                    "/api/threads"->json("""{"threads":[{"id":"t","title":"清单完成态","projectPath":"X:/fixture","status":"running"}],"hasMore":false}""")
                    "/api/models"->json("""{"models":[],"backends":[]}""")
                    "/api/approvals"->json("""{"approvals":[]}""")
                    "/api/threads/t/events"->json(JSONObject().put("status",status.get()).put("hasMore",false).put("events",history).toString())
                    else->if(path.endsWith("/queue"))json("""{"messages":[],"canSteer":false}""") else json("{}")
                }
            }
        }
        server.start()
        // MockWebServer resolves the host name when building its URL; doing that
        // on the main thread throws NetworkOnMainThreadException.
        val address=server.url("/").toString().trimEnd('/')
        lateinit var vm:NativeViewModel
        var started=false
        try{
            ui.runOnUiThread{vm=NativeViewModel(app);vm.connect(address,"fixture");started=true}
            ui.setContent{NativeApp(vm)}
            ui.waitUntil(20000){vm.state.connected&&vm.state.threads.any{it.id=="t"}&&sockets.isNotEmpty()}
            ui.runOnUiThread{vm.openThread(vm.state.threads.first{it.id=="t"})}
            ui.waitUntil(15000){vm.state.threadId=="t"&&!vm.state.loadingHistory}
            ui.waitForIdle()
            fun send(vararg rows:JSONObject){val socket=sockets.first();rows.forEach{socket.send(it.toString())}}
            fun plan(eventId:String,turnId:String,createdAt:String,vararg todos:Pair<String,String>)=JSONObject()
                .put("type","tool.started").put("threadId","t").put("eventId",eventId).put("itemId",eventId)
                .put("turnId",turnId).put("toolName","TodoWrite").put("createdAt",createdAt)
                .put("detail",JSONObject().put("todos",JSONArray().apply{
                    todos.forEach{(title,stepStatus)->put(JSONObject().put("content",title).put("status",stepStatus))}
                }).toString())
            fun scrollToCard(){ui.onNodeWithTag("messages").performScrollToNode(hasTestTag("checklistCard"));ui.waitForIdle()}
            send(plan("p1","t1","2026-12-03T10:00:01.000Z","一" to "in_progress","二" to "pending"))
            ui.waitUntil(15000){vm.state.events.any{it.eventId=="p1"}}
            ui.waitForIdle();scrollToCard()
            ui.onAllNodesWithTag("checklistCard").assertCountEquals(1)
            ui.onNodeWithTag("checklistSummary",useUnmergedTree=true).assert(hasText("清单 0/2",substring=true))
            // A second snapshot of the same turn updates the same card in place.
            send(plan("p2","t1","2026-12-03T10:00:02.000Z","一" to "completed","二" to "in_progress"))
            ui.waitUntil(15000){vm.state.events.any{it.eventId=="p2"}}
            ui.waitForIdle();scrollToCard()
            ui.onAllNodesWithTag("checklistCard").assertCountEquals(1)
            ui.onNodeWithTag("checklistSummary",useUnmergedTree=true).assert(hasText("清单 1/2",substring=true))
            ui.onNodeWithTag("checklistHeader").performClick()
            ui.onNodeWithText("二").assertIsDisplayed()
            // Completion folds the turn into a process header row with a new lazy
            // key. The card must follow it and keep the expanded body.
            status.set("completed")
            send(JSONObject().put("type","turn.completed").put("threadId","t").put("eventId","end1")
                .put("turnId","t1").put("status","completed").put("createdAt","2026-12-03T10:00:03.000Z"))
            ui.waitUntil(15000){!vm.state.running&&vm.state.events.any{it.eventId=="end1"}}
            ui.waitForIdle();scrollToCard()
            assertEquals("完成态仍只有一张清单",1,
                nativeTimeline(vm.state.events,"t",running=vm.state.running).count{it.checklist.isNotEmpty()})
            ui.onAllNodesWithTag("checklistCard").assertCountEquals(1)
            ui.onNodeWithTag("checklistSummary",useUnmergedTree=true).assert(hasText("清单 1/2",substring=true))
            ui.onNodeWithText("二").assertIsDisplayed()
            // A new turn without a plan must not inherit or move the old card.
            status.set("running")
            send(
                JSONObject().put("type","user.message").put("threadId","t").put("eventId","u2").put("itemId","u2")
                    .put("text","新的一轮，没有计划").put("createdAt","2026-12-03T10:00:04.000Z"),
                JSONObject().put("type","turn.started").put("threadId","t").put("eventId","s2").put("turnId","t2")
                    .put("createdAt","2026-12-03T10:00:04.500Z"),
            )
            ui.waitUntil(15000){vm.state.events.any{it.eventId=="u2"}}
            ui.waitForIdle();scrollToCard()
            assertEquals("新一轮不借用旧清单",1,
                nativeTimeline(vm.state.events,"t",running=vm.state.running).count{it.checklist.isNotEmpty()})
            ui.onAllNodesWithTag("checklistCard").assertCountEquals(1)
            ui.onNodeWithTag("checklistSummary",useUnmergedTree=true).assert(hasText("清单 1/2",substring=true))
            val cardTop=ui.onNodeWithTag("checklistCard").fetchSemanticsNode().boundsInRoot.top
            val nextTurnTop=ui.onNodeWithText("新的一轮，没有计划").fetchSemanticsNode().boundsInRoot.top
            assertTrue("旧卡应留在旧轮次位置、位于新一轮之前",cardTop<nextTurnTop)
            ui.onNodeWithText("二").assertIsDisplayed()
        }finally{
            runCatching{if(started)ui.runOnUiThread{vm.disconnect()}}
            runCatching{server.shutdown()}
        }
    }
}
