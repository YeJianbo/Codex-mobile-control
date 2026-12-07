package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/**
 * 折叠过程行的标题规则（0.6.607 验收失败的 3 项 + 折叠态思考展示）：
 * - 服务器给了具体标题就用它，即使短（「读取配置」）或没有独立摘要字段；
 * - 纯思考组上报 0 项操作时保持 0，显示思考摘要而不是长成「1 项操作」；
 * - 无 itemId 的两段独立思考各占一条，展开后不能把正文拼成一段。
 */
class NativeProcessSummaryTest {

    @Test fun shortGatewayTitleWinsOverTheOperationCount(){
        val event=ChatEvent(
            type="tool.started",threadId="zcode-fixture",title="读取配置",
            itemId="tool-1",turnId="turn-1",toolName="Read",
        )
        assertEquals("读取配置",nativeActivitySummary(listOf(event)))
        // 工具名（Read）和 "edit" 这类裸标识不是可读标题，仍走计数。
        val generic=event.copy(title="",toolName="Read")
        assertEquals("1 项操作",nativeActivitySummary(listOf(generic)))
    }

    @Test fun shortTitleInsideACompactedGroupIsStillUsed(){
        val compact=ChatEvent(
            type="tool.started",threadId="zcode-fixture",activityGroupId="a|b",
            activitySummary="读取配置",activityCount=1,
        )
        assertEquals("读取配置",nativeActivitySummary(listOf(compact)))
    }

    @Test fun thinkingOnlyGroupReportsZeroAndKeepsItsThoughtLabel(){
        val thought=ChatEvent(
            type="reasoning.summary",threadId="zcode-fixture",text="The",
            itemId="thought",eventId="p1",turnId="turn-1",
        )
        // 折叠态：压缩组自报 0 项操作，不能补成 1。
        val collapsed=thought.copy(activityGroupId="p1|p1")
        assertEquals("思考摘要",nativeActivitySummary(listOf(collapsed)))
        // 展开后组内容回填成同一条原始思考，标题保持不变。
        val expanded=hydrateNativeActivities(
            events=listOf(collapsed),
            groups=mapOf(("zcode-fixture" to "p1|p1") to listOf(thought)),
            details=emptyMap(),
        )
        assertEquals("思考摘要",nativeActivitySummary(expanded))
    }

    @Test fun unkeyedReasoningSegmentsSplitInHeaderAndExpandedRows(){
        val first=ChatEvent(
            type="reasoning.summary",threadId="zcode-fixture",text="分析当前配置。",
            title="分析当前配置",eventId="a",turnId="turn-1",
        )
        val second=ChatEvent(
            type="reasoning.summary",threadId="zcode-fixture",text="核对缓存来源。",
            title="核对缓存来源",eventId="b",turnId="turn-1",
        )
        val events=listOf(first,second)
        // 折叠标题取最后一段思考，而不是把两段拼成一句。
        assertEquals("核对缓存来源。",nativeActivitySummary(events))
        assertEquals(
            listOf("分析当前配置。","核对缓存来源。"),
            nativeActivityItems(events).map{it.title},
        )
    }

    @Test fun streamingPrefixGrowthStaysOneThoughtBlock(){
        val first=ChatEvent(
            type="reasoning.summary",threadId="t",text="The",title="The",
            eventId="1",turnId="turn",
        )
        val second=ChatEvent(
            type="reasoning.summary",threadId="t",text=" user asked us to check.",
            title="The user asked",eventId="2",turnId="turn",
        )
        val items=nativeActivityItems(listOf(first,second))
        assertEquals(1,items.size)
        assertEquals("The user asked us to check.",items.single().title)
    }
}
