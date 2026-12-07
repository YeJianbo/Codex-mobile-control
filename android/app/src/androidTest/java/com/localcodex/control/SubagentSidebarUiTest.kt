package com.localcodex.control

import androidx.activity.ComponentActivity
import androidx.compose.material.MaterialTheme
import androidx.compose.runtime.*
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import org.junit.*

class SubagentSidebarUiTest {
    @Test fun floatingTitleAndSidebarSelectionUseTheComposerCorner(){
        var density=1f
        ui.setContent{MaterialTheme{Column(Modifier.fillMaxSize().background(Color.Red).padding(12.dp)){
            density=LocalDensity.current.density
            CompositionLocalProvider(LocalNativeFloatingChrome provides true){
                NativeConversationTitleFrame(Modifier.fillMaxWidth().height(80.dp).testTag("cornerTitle")){Box(Modifier.fillMaxSize())}
            }
            Spacer(Modifier.height(12.dp))
            NativeComposerSurface(Modifier.fillMaxWidth().height(80.dp).testTag("cornerComposer")){}
            Spacer(Modifier.height(12.dp))
            NativeSidebarThread(main,main.id,{}, {}, {})
        }}}
        ui.waitForIdle()
        val title=ui.onNodeWithTag("cornerTitle").captureToImage().toPixelMap()
        val composer=ui.onNodeWithTag("cornerComposer").captureToImage().toPixelMap()
        val limit=(38*density).toInt()
        val titleThreshold=title[title.width/2,title.height/2].green/2
        val composerThreshold=composer[composer.width/2,composer.height/2].green/2
        var mismatch=0
        for(x in 0 until limit)for(y in 0 until limit){
            if((title[x,y].green>titleThreshold)!=(composer[x,y].green>composerThreshold))mismatch++
        }
        Assert.assertTrue("顶部浮层应使用与输入框相同的圆角，而非单独胶囊",mismatch<limit*limit*.02f)
        val selection=ui.onNodeWithTag("threadRow:main").captureToImage().toPixelMap()
        Assert.assertTrue("侧栏选中块应使用输入框的大圆角",selection[(2*density).toInt(),(11*density).toInt()].red>.99f)
    }
    @Test fun childKeepsTheFinishedParentTitleAnimatingUntilItStops(){
        val active=mutableStateOf(true)
        ui.mainClock.autoAdvance=false
        ui.setContent{MaterialTheme{
            val children=mapOf("main" to listOf(child.copy(status=if(active.value)"running" else "completed")))
            val running=threadFamilyRunning(main,children)
            val pulse=rememberNativeRunningPulse(running)
            NativeSidebarThread(main,"",{}, {}, {},pulse=pulse,running=running)
        }}
        val title=ui.onNodeWithText(main.title,useUnmergedTree=true)
        title.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription,"正在运行"))
        ui.mainClock.advanceTimeBy(160);ui.waitForIdle()
        val before=title.captureToImage().toPixelMap()
        ui.mainClock.advanceTimeBy(640);ui.waitForIdle()
        val after=title.captureToImage().toPixelMap()
        Assert.assertTrue("只有跨助手子代理运行时父会话标题也应扫光",(0 until before.width).any{x->(0 until before.height).any{y->before[x,y]!=after[x,y]}})
        ui.runOnUiThread{active.value=false}
        ui.mainClock.advanceTimeBy(32);ui.waitForIdle()
        title.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.StateDescription))
    }
    @Test fun toolbarOnlyShowsRunningChildren(){
        var selected=mutableStateOf("main")
        ui.setContent{MaterialTheme{NativeConversationAgents(listOf(main,child,nested),selected.value,{selected.value=it.id})}}
        ui.onNodeWithTag("conversationAgents").assertIsDisplayed()
        ui.onNodeWithTag("conversationAgent:child").assertDoesNotExist()
        ui.onNodeWithTag("conversationAgentsToggle").performClick()
        ui.onNodeWithTag("conversationAgent:child").performClick()
        ui.onNodeWithTag("conversationAgents").assertDoesNotExist()
        Assert.assertEquals(main,conversationParent(listOf(main,child,nested),selected.value))
    }
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()
    private val main=ThreadRecord("main",title="研究任务")
    private val child=ThreadRecord("child",status="running",subagent=NativeSubagent("main","Sol","sol"))
    private val nested=ThreadRecord("nested",subagent=NativeSubagent("child","Terra"))
    @Test fun sidebarHasInactiveAgentsWithOpenAndCloseActions(){
        val rows=listOf(main,child,nested,ThreadRecord("orphan",subagent=NativeSubagent("missing")))
        var opened="";var closed=""
        ui.setContent{MaterialTheme{androidx.compose.foundation.layout.Column{
            sidebarThreadRoots(rows).forEach{NativeSidebarThread(it,"",{}, {}, {})}
            sidebarInactiveAgents(rows).forEach{thread->NativeSidebarAgent(thread,rows.find{it.id==thread.subagent?.parentThreadId},{opened=thread.id},{closed=thread.id})}
        }}}
        ui.onNodeWithTag("threadRow:main").assertIsDisplayed()
        ui.onNodeWithTag("threadRow:child").assertDoesNotExist()
        ui.onNodeWithTag("sidebarAgent:nested").assertIsDisplayed().performClick()
        Assert.assertEquals("nested",opened)
        ui.onNodeWithTag("closeSidebarAgent:orphan").assertIsDisplayed().performClick()
        Assert.assertEquals("orphan",closed)
        Assert.assertEquals(listOf(nested),sidebarInactiveAgents(rows,"Terra"))
    }
}
