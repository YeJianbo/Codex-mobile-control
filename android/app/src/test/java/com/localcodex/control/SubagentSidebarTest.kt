package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

class SubagentSidebarTest {
    @Test fun crossHarnessChildrenUseTheSameRunningAndFinishedLists(){
        val main=ThreadRecord("codex-main")
        val child=ThreadRecord("zcode-child",status="running",subagent=NativeSubagent("codex-main","GLM","跨助手"))
        val nested=ThreadRecord("deepseek-child",status="completed",subagent=NativeSubagent("zcode-child","DeepSeek","跨助手"))
        val rows=listOf(main,child,nested)
        assertEquals(listOf(child),conversationRunningAgents(rows,main.id))
        assertEquals(listOf(nested),conversationFinishedAgents(rows,main.id))
        assertEquals(main,conversationParent(rows,child.id))
        assertEquals(listOf(main),sidebarThreadRoots(rows))
    }
    private val parent=ThreadRecord("main",title="研究任务")
    private val child=ThreadRecord("child",title="review",subagent=NativeSubagent("main","Sol","sol","review"))
    private val nested=ThreadRecord("nested",subagent=NativeSubagent("child","Terra"))
    @Test fun inactiveAgentsHaveTheirOwnSearchableSidebarSection(){
        assertEquals(listOf(parent),sidebarThreadRoots(listOf(nested,child,parent)))
        assertTrue(sidebarThreadRoots(listOf(nested,child,parent),"Terra").isEmpty())
        assertTrue(sidebarThreadRoots(listOf(child,parent),"review").isEmpty())
        assertEquals("子代理 · Sol",subagentLabel(child))
        assertEquals(listOf(nested,child),sidebarInactiveAgents(listOf(nested,child,parent)))
        assertEquals(listOf(nested),sidebarInactiveAgents(listOf(nested,child,parent),"Terra"))
        assertEquals(listOf(nested,child),sidebarInactiveAgents(listOf(nested,child,parent),"review"))
        assertTrue(sidebarInactiveAgents(listOf(child.copy(status="running"),nested.copy(status="starting"))).isEmpty())
        assertTrue(sidebarInactiveAgents(listOf(child.copy(goal=NativeGoal(objective="task",status="active")))).isEmpty())
    }
    @Test fun missingParentKeepsAnAgentAccessibleAndReturnAvailable(){
        assertEquals(listOf(child),sidebarInactiveAgents(listOf(child)))
        assertEquals("main",conversationParent(listOf(child),"child")?.id)
    }
    @Test fun returnsToTheImmediateParentAndRetainsItsLineage(){
        val rows=listOf(nested,child,parent)
        assertEquals(child,conversationParent(rows,"nested"))
        assertEquals(parent,conversationParent(rows,"child"))
        assertNull(conversationParent(rows,"main"))
        assertEquals(rows,conversationLineage(rows,"nested"))
        assertTrue(sidebarInactiveAgents(rows,filter=NativeThreadFilter.RUNNING).isEmpty())
        assertTrue(sidebarInactiveAgents(rows,filter=NativeThreadFilter.UNREAD).isEmpty())
    }
    @Test fun runningDescendantsKeepTheirParentInProgress(){
        assertTrue(threadFamilyRunning(parent,mapOf("main" to listOf(child),"child" to listOf(nested.copy(status="running")))))
        assertTrue(threadFamilyRunning(parent,mapOf("main" to listOf(child),"child" to listOf(nested.copy(status="starting")))))
        assertFalse(threadFamilyRunning(parent,mapOf("main" to listOf(child),"child" to listOf(nested))))
    }
    @Test fun unreadOnlyIncludesUnreadConversations(){
        val unreadChild=child.copy(unread=true)
        assertTrue(sidebarInactiveAgents(listOf(parent,unreadChild),filter=NativeThreadFilter.UNREAD).isEmpty())
        assertTrue(sidebarThreadRoots(listOf(parent,unreadChild),filter=NativeThreadFilter.UNREAD).isEmpty())
        val unreadParent=parent.copy(unread=true,status="running")
        assertEquals(listOf(unreadParent),sidebarThreadRoots(listOf(unreadParent,unreadChild),filter=NativeThreadFilter.UNREAD))
    }
    @Test fun runningNestedAgentsRemainReachableAfterTheirParentStops(){
        val running=nested.copy(status="running")
        val unrelated=ThreadRecord("other",status="running",subagent=NativeSubagent("another"))
        assertEquals(listOf(running),conversationRunningAgents(listOf(running,child,parent,unrelated),"main"))
        assertEquals(listOf(running),conversationRunningAgents(listOf(running,child,parent),"child"))
        assertTrue(conversationRunningAgents(listOf(running,child,parent),"nested").isEmpty())
        assertTrue(conversationRunningAgents(listOf(nested,child,parent),"main").isEmpty())
    }
    @Test fun finishedAgentsStayWithTheirConversation(){
        val running=nested.copy(status="running")
        val other=ThreadRecord("unrelated",subagent=NativeSubagent("other"))
        assertEquals(listOf(child),conversationFinishedAgents(listOf(parent,child,running,other),"main"))
        assertEquals(listOf(running),conversationRunningAgents(listOf(parent,child,running,other),"main"))
        assertEquals(listOf(nested),conversationFinishedAgents(listOf(parent,child,nested),"child"))
    }
    @Test fun cyclicAgentMetadataRemainsHidden(){
        val a=ThreadRecord("a",subagent=NativeSubagent("b"));val b=ThreadRecord("b",subagent=NativeSubagent("a"))
        assertTrue(sidebarThreadRoots(listOf(b,a)).isEmpty())
        assertEquals(listOf(a,b),conversationLineage(listOf(b,a),"a"))
        assertEquals(listOf(b.copy(status="starting")),conversationRunningAgents(listOf(a,b.copy(status="starting")),"a"))
    }
    @Test fun historyPagesMergeWithoutRepeatsAndKeepServerOrder(){
        val first=listOf(
            ThreadRecord("b",updatedAt="2026-01-01T10:00:00Z",subagent=NativeSubagent("main")),
            ThreadRecord("a",updatedAt="2026-01-01T10:00:00Z",subagent=NativeSubagent("main")),
        )
        val second=listOf(
            ThreadRecord("a",updatedAt="2026-01-01T10:00:00Z",subagent=NativeSubagent("main")),
            ThreadRecord("c",updatedAt="2025-12-31T10:00:00Z",subagent=NativeSubagent("main")),
        )
        val merged=mergeSubagentHistoryRows(first,second)
        assertEquals(listOf("b","a","c"),merged.map{it.id})
        assertEquals(3,merged.size)
        // Same-second rows sort by id descending, matching the server cursor.
        assertTrue(compareSubagentHistory(first[0],first[1])<0)
    }
}
