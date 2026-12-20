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

    @Test fun reasoningKeepsItsCollapsedTitleWhenTheBodyIsHydrated(){
        val thought=ChatEvent(
            type="reasoning.summary",threadId="fixture",eventId="thought",turnId="turn",
            text="Read the implementation and verify how preview returns to its default mode.",
        )
        val collapsed=thought.copy(text="",title="思考摘要",activityGroupId="thought|thought",
            activitySummary="Checking preview behavior",activityCount=0,detailsDeferred=true)
        val before=nativeActivitySummary(listOf(collapsed))
        val hydrated=hydrateNativeActivities(listOf(collapsed),mapOf(("fixture" to "thought|thought") to listOf(thought)),emptyMap())
        assertEquals("Checking preview behavior",before)
        assertEquals(before,nativeActivitySummary(hydrated))
        assertEquals(thought.text,nativeActivityItems(hydrated).single().detail)
    }

    @Test fun mixedCompactPlaceholderWhoseFirstEventIsReasoningIsNotPureReasoning(){
        // 服务器占位复用组首事件：首条 reasoning.summary 但组内有 1 个操作，
        // 不能按纯思考行渲染（回填会变工具行、展开态 kind 也会翻面）。
        val mixed=ChatEvent(
            type="reasoning.summary",threadId="fixture",eventId="rs1",
            activityGroupId="rs1|t2",activityCount=1,detailsDeferred=true,
        )
        assertFalse(nativeIsReasoningGroup(listOf(mixed)))
        // 标题同样按操作数走：回填前与回填后都是「1 项操作」，行不跳字。
        assertEquals("1 项操作",nativeActivitySummary(listOf(mixed)))
        val hydrated=listOf(
            ChatEvent(type="reasoning.summary",threadId="fixture",eventId="rs1",itemId="rs",turnId="turn-1",text="The"),
            ChatEvent(type="tool.started",threadId="fixture",eventId="s1",itemId="call-1",turnId="turn-1",title="Read"),
            ChatEvent(type="tool.completed",threadId="fixture",eventId="e1",itemId="call-1",status="ok"),
        )
        assertFalse(nativeIsReasoningGroup(hydrated))
        assertEquals("1 项操作",nativeActivitySummary(hydrated))
        // 纯思考占位（上报 0）与普通纯思考仍是纯思考组。
        assertTrue(nativeIsReasoningGroup(listOf(mixed.copy(activityCount=0))))
        assertTrue(nativeIsReasoningGroup(listOf(hydrated.first())))
    }

    @Test fun compactPureReasoningPreviewShowsServerSummaryAndNeverInventsCopy(){
        val placeholder=ChatEvent(
            type="reasoning.summary",threadId="fixture",eventId="thought",title="思考摘要",
            activityGroupId="thought|thought",activitySummary="Checking preview behavior",
            activityCount=0,detailsDeferred=true,
        )
        assertEquals("Checking preview behavior",nativeCompactReasoningPreview(listOf(placeholder)))
        // 没有服务端摘要时用可读的占位标题。
        assertEquals(
            "Checking the preview behavior carefully",
            nativeCompactReasoningPreview(listOf(placeholder.copy(activitySummary="",title="Checking the preview behavior carefully"))),
        )
        // 仅签名、通用计数、无组混合：没有可见摘要就不渲染，绝不造文案。
        assertEquals("",nativeCompactReasoningPreview(listOf(placeholder.copy(activitySummary="",title="",text="<signature>abc</signature>"))))
        assertEquals("",nativeCompactReasoningPreview(listOf(placeholder.copy(activitySummary="2 项操作",title=""))))
        assertEquals("",nativeCompactReasoningPreview(listOf(placeholder.copy(activityCount=1))))
        assertEquals("",nativeCompactReasoningPreview(listOf(placeholder.copy(activityGroupId=""))))
    }

    @Test fun aCompletedContainerCanUnwrapItsSingleReasoningGroup(){
        val event=ChatEvent(type="reasoning.summary",threadId="fixture",text="Check the preview.")
        val reasoning=NativeBlock("thought",event,activities=listOf(event))
        val completion=NativeBlock("completed",event,children=listOf(reasoning),endedAt="end-time")
        assertTrue(nativeIsReasoningGroup(reasoning.activities))
        assertEquals(reasoning.copy(endedAt="end-time"),nativeSingleProcessChild(completion))
        assertNull(nativeSingleProcessChild(completion.copy(children=listOf(reasoning,reasoning.copy(key="next")))))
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
