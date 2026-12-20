package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

class NativeActivityHydrationTest {
    private fun event(thread:String,id:String,group:String="",text:String="")=
        ChatEvent(type="tool.output",threadId=thread,eventId=id,activityGroupId=group,text=text,detailsDeferred=text.isEmpty())

    @Test fun sameRecordIdsInDifferentConversationsKeepIndependentDetailsAndGroups(){
        val first=event("A","output",text="A的输出")
        val second=event("B","output",text="B的输出")
        val groups=mapOf(("A" to "group") to listOf(event("A","output")),("B" to "group") to listOf(event("B","output")))
        val details=mapOf(("A" to "output") to first,("B" to "output") to second)
        assertEquals(listOf(first,second),hydrateNativeActivities(listOf(event("A","summary","group"),event("B","summary","group")),groups,details))
        assertEquals(listOf(second,first),hydrateNativeActivities(listOf(event("B","output"),event("A","output")),groups,details))
    }

    @Test fun unopenedAndUnrelatedCachedActivitiesKeepTheOriginalSnapshot(){
        val events=(0 until 5000).map{event("A","event:$it")}
        assertSame(events,hydrateNativeActivities(events,emptyMap(),emptyMap()))
        assertSame(events,hydrateNativeActivities(events,mapOf(("B" to "group") to listOf(event("B","event:0"))),mapOf(("B" to "event:0") to event("B","event:0",text="其他会话"))))
        // An empty group cannot remove its placeholder before a successful load.
        assertSame(events,hydrateNativeActivities(events,mapOf(("A" to "") to emptyList()),emptyMap()))
    }

    private fun call(thread:String,id:String,type:String,turn:String="",item:String="call-1",text:String="")=
        ChatEvent(type=type,threadId=thread,eventId=id,turnId=turn,itemId=item,text=text)

    @Test fun fallbackMatchesSameThreadSameFirstEventWhenOnlyTheTailChanges(){
        val members=listOf(
            call("t","first","tool.started",turn="turn-1"),
            call("t","t2","tool.completed",turn="turn-1"),
        )
        val placeholder=ChatEvent(
            type="tool.started",threadId="t",eventId="first",turnId="turn-1",itemId="call-1",
            activityGroupId="first|t9",activityCount=1,detailsDeferred=true,
        )
        val groups=mapOf(("t" to "first|t2") to members)
        assertEquals(members,nativeFallbackActivityGroup(groups,placeholder))
        // 精确组已缓存时不越权回退；无组事件不回退。
        val withExact=groups+((("t" to "first|t9")) to members)
        assertNull(nativeFallbackActivityGroup(withExact,placeholder))
        assertNull(nativeFallbackActivityGroup(groups,placeholder.copy(activityGroupId="")))
    }

    @Test fun fallbackRejectsOtherThreadOtherFirstEventAndOtherTurn(){
        val members=listOf(call("t","first","tool.started",turn="turn-1"))
        val placeholder=ChatEvent(
            type="tool.started",threadId="t",eventId="first",turnId="turn-1",itemId="call-1",
            activityGroupId="first|t9",activityCount=1,detailsDeferred=true,
        )
        assertNull(nativeFallbackActivityGroup(mapOf(("other" to "first|t2") to members),placeholder))
        val otherGroup=listOf(call("t","other","tool.started",turn="turn-1"))
        assertNull(nativeFallbackActivityGroup(mapOf(("t" to "other|t2") to otherGroup),placeholder))
        assertNull(nativeFallbackActivityGroup(mapOf(("t" to "first|t2") to listOf(call("t","first","tool.started",turn="turn-2"))),placeholder))
        // 同首事件更新的版本成员更多时优先采用更全的版本。
        val fuller=members+call("t","t3","tool.completed",turn="turn-1")
        assertEquals(fuller,nativeFallbackActivityGroup(
            linkedMapOf(("t" to "first|t2") to members,("t" to "first|t9x") to fuller),placeholder))
    }

    @Test fun expandedItemsStayPutOnFallbackMembersUntilTheNewGroupArrives(){
        val members=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",eventId="rs",turnId="turn-1",itemId="think",text="先看代码再执行。"),
            call("t","s1","tool.started",turn="turn-1",text=""),
            call("t","o1","tool.output",turn="",text="长输出正文"),
            call("t","e1","tool.completed",turn="",text=""),
        )
        val placeholder=ChatEvent(
            type="reasoning.summary",threadId="t",eventId="rs",turnId="turn-1",itemId="think",
            activityGroupId="rs|e2",activityCount=1,detailsDeferred=true,
        )
        val exactItems=nativeActivityItems(members)
        val duringFallback=nativeActivityItemsWithFallback(listOf(placeholder)){members}
        // 新组未到时展开行与精确回填后完全一致：同一批 key、同一批类型，
        // 阅读位置不因占位替换而漂移。
        assertEquals(exactItems.map{it.key},duringFallback.map{it.key})
        assertEquals(exactItems.map{it.type},duringFallback.map{it.type})
        // 没有可回退的缓存时仍是旧行为：占位跳过、不冒出行。
        assertTrue(nativeActivityItemsWithFallback(listOf(placeholder)){null}.isEmpty())
        // 与组内成员重叠的 live 事件不因回退而重复成行。
        val live=members[1].copy(eventId="s1-live")
        val overlapped=nativeActivityItemsWithFallback(listOf(live,placeholder)){members}
        assertEquals(exactItems.map{it.key},overlapped.map{it.key})
    }

    @Test fun loadedActivitiesReplaceOnlyTheirOwnEntriesWithoutMutatingTheOriginal(){
        val before=event("A","before")
        val summary=event("A","summary","group")
        val after=event("A","after")
        val events=listOf(before,summary,after)
        val grouped=event("A","grouped",text="组内输出")
        val loaded=event("A","after",text="单条输出")
        val groups=mapOf(("A" to "group") to listOf(grouped))
        val details=mapOf(("A" to "after") to loaded)
        assertEquals(listOf(before,grouped,loaded),hydrateNativeActivities(events,groups,details))
        assertEquals(listOf(before,summary,after),events)
        assertTrue(after.detailsDeferred)
        val alreadyLoaded=listOf(grouped,loaded)
        assertSame(alreadyLoaded,hydrateNativeActivities(alreadyLoaded,groups,details))
    }
}
