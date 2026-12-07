package com.localcodex.control

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.material.MaterialTheme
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
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class NativeRequestRecordsUiTest{
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()
    @Test fun requestKeepsSmallAmountsAndExpandsMetering(){
        val row=JSONObject().put("id","request-a").put("source","router").put("model","gpt-6.1-sol").put("time",1792494000000L)
            .put("totalTokens",110).put("inputTokens",100).put("outputTokens",10).put("cachedTokens",50).put("durationMs",1000).put("averageTPS",10)
            .put("cost",JSONObject().put("usd",.000321).put("basis","reference"))
        ui.setContent{MaterialTheme{RequestRecordCard(row)}}
        ui.onNodeWithText("$0.000321").assertExists()
        ui.onNodeWithText("6.1 Sol").performClick()
        ui.onNodeWithText("50.0%").assertExists()
        ui.onNodeWithText("输入 100 · 输出 10",substring=true).assertExists()
        ui.onNodeWithText("响应档位 未记录 · 请求档位 未记录").assertExists()
    }

    @Test fun sessionUsageFollowsTheRangeAndSurvivesPagination(){
        val app=ApplicationProvider.getApplicationContext<Application>()
        assumeTrue(app.packageName.endsWith(".remotecheck"))
        val queries=CopyOnWriteArrayList<Triple<String?,String?,String?>>()
        fun json(body:String)=MockResponse().setHeader("Content-Type","application/json").setBody(body)
        MockWebServer().use{server->
            server.dispatcher=object:Dispatcher(){
                override fun dispatch(request:RecordedRequest):MockResponse{
                    val url=request.requestUrl!!
                    return when(url.encodedPath){
                        "/health"->json("""{"ok":true,"protocolVersion":1,"minAndroidProtocolVersion":1,"capabilities":["thread-request-records"]}""")
                        "/ws"->MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                            override fun onOpen(webSocket:WebSocket,response:Response){webSocket.send("""{"type":"connected","protocolVersion":1,"capabilities":["thread-request-records"]}""")}
                        })
                        "/api/mobile-management/statistics/requests"->{
                            val range=url.queryParameter("range")
                            val cursor=url.queryParameter("cursor")
                            queries.add(Triple(range,cursor,url.queryParameter("threadId")))
                            when{
                                range=="today"->json("""{"rows":[],"rangeSummary":{"requestCount":1,"totalTokens":17,"cachedTokens":null,"partialFields":[]}}""")
                                cursor=="second"->json("""{"rows":[],"rangeSummary":{"requestCount":4,"totalTokens":80,"partialFields":["totalTokens"]}}""")
                                else->json("""{"rows":[],"hasMore":true,"nextCursor":"second","rangeSummary":{"requestCount":4,"totalTokens":80,"partialFields":["totalTokens"]}}""")
                            }
                        }
                        "/api/threads"->json("""{"threads":[]}""")
                        else->json("{}")
                    }
                }
            }
            server.start()
            val address=server.url("/").toString().trimEnd('/')
            val vm=NativeViewModel(app)
            try{
                ui.setContent{MaterialTheme{NativeRequestRecords(vm,{},threadId="range-test")}}
                ui.runOnUiThread{vm.connect(address,"range-fixture")}
                fun waitForText(value:String)=ui.waitUntil(15_000){ui.onAllNodesWithText(value).fetchSemanticsNodes().isNotEmpty()}
                waitForText("≥80")
                ui.onNodeWithText("缓存命中").assertDoesNotExist()
                ui.onNodeWithText("下一页").performScrollTo().performClick()
                waitForText("第 2 页")
                ui.waitUntil(15_000){queries.any{it.second=="second"}}
                ui.onNodeWithTag("requestRecords").performScrollToNode(hasTestTag("requestRangeSummary"))
                ui.onNodeWithText("≥80").assertExists()
                ui.onNodeWithTag("requestRecords").performScrollToNode(hasText("今天"))
                ui.onNodeWithText("今天").performClick()
                waitForText("17")
                ui.onNodeWithText("≥80").assertDoesNotExist()
                assertEquals(listOf(Triple("all","","range-test"),Triple("all","second","range-test"),Triple("today","","range-test")),queries.distinct())
            }finally{ui.runOnUiThread{vm.disconnect()}}
        }
    }
}
