package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/**
 * ZCode dynamic-workflow progress reaches the phone as ordinary timeline
 * records. They must survive the visibility filters and collapse per itemId,
 * otherwise a run with hundreds of node updates floods the transcript.
 */
class NativeWorkflowProgressTest {
    private fun workflow(itemId:String,kind:String,title:String,text:String,status:String="")=
        ChatEvent(type="workflow.progress",threadId="t",itemId=itemId,title=title,text=text,status=status,eventId="wf:$itemId:$kind:$text")

    private val turnStart=ChatEvent(type="turn.started",threadId="t",turnId="turn1",eventId="e1")
    private val turnEnd=ChatEvent(type="turn.completed",threadId="t",turnId="turn1",status="completed",eventId="e2")

    @Test fun workflowProgressStaysVisibleAndJoinsTheActivityGroup(){
        val events=listOf(
            ChatEvent(type="user.message",threadId="t",text="跑个工作流",eventId="e0"),
            turnStart,
            workflow("workflow:run1:run-launched","run-launched","工作流开始","启动工作流，共 3 个阶段：调研、实现、验收"),
            workflow("workflow:run1:phase-entered:实现","phase-entered","工作流阶段","进入阶段 2：实现"),
            turnEnd,
        )
        val blocks=nativeTimeline(events,"t")
        assertEquals(listOf("user.message","process.completed"),blocks.map{it.event.type})
        val group=blocks.flatMap{if(it.activities.isNotEmpty())listOf(it) else it.children}.firstOrNull{it.activities.isNotEmpty()}
        assertNotNull("workflow progress must form an activity group",group)
        val entries=nativeActivityItems(group!!.activities)
        assertEquals(2,entries.size)
        assertEquals("工作流开始",entries[0].title)
        assertEquals("工作流阶段",entries[1].title)
        assertEquals("进入阶段 2：实现",prepareNativeActivityDetail(entries[1]).text)
    }

    @Test fun repeatedNodeUpdatesCollapseOntoOneRow(){
        val events=listOf(
            ChatEvent(type="user.message",threadId="t",text="继续",eventId="e0"),
            turnStart,
            workflow("workflow:run1:node-progress:ask@2","node-progress","工作流节点","节点进行中：ask@2 第 1 轮"),
            workflow("workflow:run1:node-progress:ask@2","node-progress","工作流节点","节点进行中：ask@2 第 2 轮"),
            workflow("workflow:run1:node-progress:ask@2","node-progress","工作流节点","节点进行中：ask@2 第 3 轮"),
            turnEnd,
        )
        val blocks=nativeTimeline(events,"t")
        assertEquals(listOf("user.message","process.completed"),blocks.map{it.event.type})
        val group=blocks.flatMap{if(it.activities.isNotEmpty())listOf(it) else it.children}.first{it.activities.isNotEmpty()}
        val entries=nativeActivityItems(group.activities)
        assertEquals(1,entries.size)
        // The newest summary is the row body; earlier rounds stay in the source.
        assertTrue(prepareNativeActivityDetail(entries.single()).text.contains("第 3 轮"))
    }

    @Test fun aSettledWorkflowNoLongerMarksTheTurnAsExecuting(){
        val running=listOf(turnStart,workflow("workflow:run1:node-executing:a","node-executing","工作流节点","节点执行中：a"))
        val settled=running+workflow("workflow:run1:run-settled","run-settled","工作流结束","工作流结束：completed",status="ok")
        assertTrue(nativeActivityRunning(running.drop(1),running,true))
        assertFalse(nativeActivityRunning(settled.drop(1),settled,true))
    }
}
