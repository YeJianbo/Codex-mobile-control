package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test
import java.security.MessageDigest

class NativeOutputIntegrityTest {
    private fun delta(index:Int,text:String="段$index|",item:String="reply")=ChatEvent("message.delta","t",text=text,itemId=item,eventId="delta-$index",createdAt="2026-10-04T06:26:%02dZ".format(index.coerceAtMost(59)))
    private fun text(events:List<ChatEvent>)=nativeTimeline(events,"t",running=true).filter{it.event.type=="message.delta"}.joinToString(""){it.event.text}
    @Test fun aSuffixOnlyHistoryPollCannotDeleteTheKnownPrefix(){
        val events=(0 until 1300).map{delta(it)}
        assertEquals(text(events),text(reconcileNativeHistory(events,events.takeLast(200),false)))
    }
    @Test fun aDelayedPollKeepsBothEarlierLiveTextAndNotificationsReceivedDuringTheRead(){
        val events=(0 until 10).map{delta(it,"同字|")}
        assertEquals(text(events),text(reconcileNativeHistory(events,events.subList(3,7),false)))
        assertEquals(events.map{it.eventId},reconcileNativeHistory(events,events.subList(3,7),false).map{it.eventId})
    }
    @Test fun aFullSavedItemReplacesFragmentsOnceAndKeepsTheSameRow(){
        val events=(0 until 8).map{delta(it)}
        val saved=delta(9,text(events)).copy(eventId="history:full")
        val result=reconcileNativeHistory(events,listOf(saved),false)
        assertEquals(listOf(saved),result)
        assertEquals(nativeTimeline(events,"t",running=true).single().key,nativeTimeline(result,"t",running=true).single().key)
    }
    @Test fun anOlderItemSnapshotDoesNotRollBackItsAlreadyReceivedSuffix(){
        val saved=delta(0,"前半段").copy(eventId="history:partial")
        val live=listOf(saved,delta(1,"后半段"),delta(2,"🙂"))
        assertEquals("前半段后半段🙂",text(reconcileNativeHistory(live,listOf(saved),false)))
        val full=saved.copy(eventId="history:full",text="前半段后半段🙂",createdAt="2026-10-04T06:27:00Z")
        assertEquals(listOf(full),reconcileNativeHistory(live,listOf(full),false))
    }
    @Test fun aSnapshotWithSomeLiveSuffixesDoesNotAppendTheSuffixTwice(){
        val saved=delta(0,"前文").copy(eventId="history:partial")
        val b=delta(1,"中段");val c=delta(2,"尾段")
        val old=listOf(saved,b,c)
        val reconciled=reconcileNativeHistory(old,listOf(saved,b),false)
        assertEquals("前文中段尾段",text(reconciled))
        assertTrue(reconciled.any{it.eventId==b.eventId})
        assertEquals("前文中段尾段",text(reconcileNativeHistory(reconciled,listOf(saved,b,c),false)))
        assertEquals("前文中段",text(reconcileNativeHistory(listOf(saved,b),listOf(saved,b),false)))
    }
    @Test fun zcodeNativePartReplacesTheSameReplyUnderItsLiveMessageId(){
        val live=listOf(
            delta(1,"第一段",item="turn:msg_native:0").copy(turnId="turn",createdAt="2026-11-14T15:18:35.196Z"),
            delta(2,"第二段",item="turn:msg_native:0").copy(turnId="turn",createdAt="2026-11-14T15:18:37.596Z"),
        )
        val saved=ChatEvent("message.delta","t",turnId="turn",itemId="part_native",eventId="zcode-history:session:part_native",text="第一段第二段",textComplete=true,createdAt="2026-11-14T15:18:26.374Z")
        val result=reconcileNativeHistory(live,listOf(saved),false)
        assertEquals("第一段第二段",text(result))
        assertEquals(listOf(saved),result)
        assertEquals(result,reconcileNativeHistory(result,listOf(saved),false))
    }
    @Test fun zcodeMatchingDoesNotRemoveIndependentIdenticalRepliesOrDifferentTurns(){
        val live=delta(1,"相同回复",item="turn:msg:0").copy(turnId="turn",createdAt="2026-11-14T15:18:35Z")
        val saved=live.copy(itemId="part",eventId="zcode-history:session:part",textComplete=true,createdAt="2026-11-14T15:18:26Z")
        val other=live.copy(eventId="second",itemId="turn:other:0")
        assertEquals(3,reconcileNativeHistory(listOf(live,other),listOf(saved),false).size)
        assertEquals(2,reconcileNativeHistory(listOf(live.copy(turnId="another")),listOf(saved),false).size)
        assertEquals(3,reconcileNativeHistory(listOf(live),listOf(saved,saved.copy(eventId="zcode-history:session:second",itemId="second")),false).size)
    }
    @Test fun zcodePartialLiveFragmentsAndSettledTurnsNeverRepeatBehindHistory(){
        val partialLive=delta(1,"第一段",item="turn:prt_tmp:0").copy(turnId="turn",createdAt="2026-11-29T03:37:34.390Z")
        val saved=ChatEvent("message.delta","t",turnId="turn",itemId="part_db",eventId="zcode-history:session:part_db",text="第一段第二段",textComplete=true,createdAt="2026-11-29T03:37:16.854Z")
        assertEquals(listOf(saved),reconcileNativeHistory(listOf(partialLive),listOf(saved),false))
        val staleExtra=delta(2,"重试残留碎片",item="turn:prt_retry:1").copy(turnId="turn",createdAt="2026-11-29T03:37:35.500Z")
        val done=ChatEvent("turn.completed","t",turnId="turn",eventId="zcode-history:session:end",status="completed",createdAt="2026-11-29T03:37:36.668Z")
        assertEquals(listOf(saved,done),reconcileNativeHistory(listOf(partialLive,staleExtra),listOf(saved,done),false))
    }
    @Test fun aSavedOlderTurnDoesNotRetainItsDuplicateLiveUserAndReply(){
        val old=listOf(ChatEvent("user.message","t",text="问",eventId="u",createdAt="2026-10-04T06:24:00Z"),delta(0))
        val incoming=listOf(old[0].copy(eventId="history:u"),old[1].copy(eventId="history:a",createdAt="2026-10-04T06:27:00Z"))
        assertEquals(incoming,reconcileNativeHistory(old,incoming,false))
    }
    @Test fun aCompletedItemIsAuthoritativeAndCanCorrectAnAlreadyDuplicatedSuffix(){
        val saved=delta(0,"正文").copy(eventId="history:complete",textComplete=true)
        val duplicated=listOf(saved.copy(textComplete=false),delta(1,"重复尾段"))
        assertEquals(listOf(saved),reconcileNativeHistory(duplicated,listOf(saved),false))
    }
    @Test fun completedCorrectionsAndIncompleteSuffixRecoveryStayIndependent(){
        val oldComplete=delta(0,"需要修正的旧正文",item="complete")
        val partial=delta(1,"前文",item="partial").copy(eventId="history:partial")
        val suffix=delta(2,"尾段",item="partial")
        val completed=oldComplete.copy(eventId="history:complete",text="修正",textComplete=true)
        val recovered=reconcileNativeHistory(listOf(oldComplete,partial,suffix),listOf(completed,partial),false)
        assertEquals(listOf(completed,partial.copy(text="前文尾段")),recovered)
    }
    @Test fun aReadOnlyVersionedCloudSnapshotReplacesItsPreviousSummary(){
        val old=listOf(ChatEvent("user.message","cloud-snapshot:t",text="旧请求",eventId="snapshot:t:old:0"),
            ChatEvent("message.delta","cloud-snapshot:t",text="旧摘要",eventId="snapshot:t:old:1",itemId="snapshot:1"))
        val updated=listOf(old[0].copy(text="新请求",eventId="snapshot:t:new:0"),old[1].copy(text="新摘要",eventId="snapshot:t:new:1"))
        assertEquals(updated,reconcileNativeHistory(old,updated,false,retainLive=false))
    }
    @Test fun nativeHarnessHistoryCannotBeAppendedAfterANewerWindow(){
        for(prefix in listOf("zcode-history:","deepseek-history:")){
            val old=ChatEvent("user.message","t",text="旧消息",eventId=prefix+"old",createdAt="2026-10-31T09:22:00Z")
            val latest=ChatEvent("user.message","t",text="新消息",eventId=prefix+"new",createdAt="2026-10-31T09:56:00Z")
            assertEquals(listOf(latest),reconcileNativeHistory(listOf(old),listOf(latest),true))
            val live=ChatEvent("message.delta","t",text="实时回复",eventId="live:reply",itemId="reply",createdAt="2026-10-31T09:57:00Z")
            assertEquals(listOf(old,latest,live),reconcileNativeHistory(listOf(old,live),listOf(latest),true))
        }
    }
    private fun sha(value:String)=MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString(""){"%02x".format(it)}
    @Test fun longActiveReplyIsNeverCutAtTheEventLimit(){
        val id="antigravity-fixture"
        val pieces=(0 until 6100).map{"段🙂$it|"}
        val events=listOf(ChatEvent(type="user.message",threadId=id,text="fixture"))+pieces.mapIndexed{i,text->ChatEvent(type="message.delta",threadId=id,itemId="reply",eventId="delta-$i",text=text)}
        val retained=retainNativeConversationEvents(events)
        assertEquals("user.message",retained.first().type)
        assertEquals(sha(pieces.joinToString("")),sha(nativeTimeline(retained,id).filter{it.event.type=="message.delta"}.joinToString(""){it.event.text}))
    }
    @Test fun oldExchangesAreDroppedOnlyAtAUserBoundary(){
        val events=listOf(ChatEvent(type="user.message",text="old"),ChatEvent(type="message.delta",text="old reply"),ChatEvent(type="user.message",text="current"),ChatEvent(type="message.delta",text="a"),ChatEvent(type="message.delta",text="b"))
        assertEquals(events.drop(2),retainNativeConversationEvents(events,2))
    }
    @Test fun coalescedStreamingFragmentsAreNotReappendedWithoutTheirFirstChunk(){
        val head=delta(0,"Z",item="reply:4").copy(turnId="turn-1",threadId="pi-1")
        val f1=delta(1,"Code E",item="reply:4").copy(turnId="turn-1",threadId="pi-1")
        val f2=delta(2,"CNU",item="reply:4").copy(turnId="turn-1",threadId="pi-1")
        val newer=delta(3,"!",item="reply:4").copy(turnId="turn-1",threadId="pi-1")
        val coalesced=head.copy(text="ZCode ECNU")
        val merged=reconcileNativeHistory(listOf(head,f1,f2,newer),listOf(coalesced),false)
        assertEquals(listOf(coalesced,newer),merged)
        val thinkHead=ChatEvent("reasoning.summary","pi-1",text="先",itemId="think:1",turnId="turn-1",eventId="r-0")
        val thinkSnap=thinkHead.copy(eventId="r-1",text="快照",textSnapshot=true)
        val thinkTail=thinkHead.copy(eventId="r-2",text="尾")
        val thinkNew=thinkHead.copy(eventId="r-3",text="!")
        val thinkCoalesced=thinkHead.copy(text="快照尾",textSnapshot=true)
        val thinkMerged=reconcileNativeHistory(listOf(thinkHead,thinkSnap,thinkTail,thinkNew),listOf(thinkCoalesced),false)
        assertEquals(listOf(thinkCoalesced,thinkNew),thinkMerged)
    }
    @Test fun coalescedStreamAbsorbsInterleavedControlAndMissingHeadFragments(){
        val head=delta(0,"第一段",item="reply:4").copy(turnId="turn-1",threadId="pi-1",createdAt="2026-01-01T00:00:01.000Z")
        val ext=ChatEvent("ext.status","pi-1",turnId="turn-1",eventId="ext-1",text="running")
        val f1=delta(1,"第二段",item="reply:4").copy(turnId="turn-1",threadId="pi-1",createdAt="2026-01-01T00:00:01.200Z")
        val f2=delta(2,"第三段",item="reply:4").copy(turnId="turn-1",threadId="pi-1",createdAt="2026-01-01T00:00:01.400Z")
        val newer=delta(3,"!",item="reply:4").copy(turnId="turn-1",threadId="pi-1",createdAt="2026-01-01T00:00:01.800Z")
        val coalesced=head.copy(text="第一段第二段第三段",updatedAt="2026-01-01T00:00:01.400Z")
        // Interleaved transient event must not prevent absorbing f1/f2.
        assertEquals(listOf(coalesced,ext,newer),reconcileNativeHistory(listOf(head,ext,f1,f2,newer),listOf(coalesced),false))
        // Missing head fragment on reconnect must still absorb trailing f1/f2 without dropping newer '!'.
        assertEquals(listOf(coalesced,newer),reconcileNativeHistory(listOf(f1,f2,newer),listOf(coalesced),false))
    }
    @Test fun multiPartZcodeAndDuplicateAgyCommentaryDoNotRepeat(){
        val s1=delta(1,"前半",item="t1:msg:0").copy(turnId="t1",threadId="zcode-t")
        val s2=delta(2,"后半",item="t1:msg:1").copy(turnId="t1",threadId="zcode-t")
        val h1=ChatEvent("message.delta","zcode-t",turnId="t1",itemId="p1",eventId="zcode-history:s:p1",text="前半补全",textComplete=true)
        val h2=ChatEvent("message.delta","zcode-t",turnId="t1",itemId="p2",eventId="zcode-history:s:p2",text="后半补全",textComplete=true)
        assertEquals(listOf(h1,h2),reconcileNativeHistory(listOf(s1,s2),listOf(h1,h2),false))

        val agyEvents=listOf(
            ChatEvent("user.message","agy-t",turnId="turn-1",eventId="u1",text="问"),
            ChatEvent("message.delta","agy-t",turnId="turn-1",itemId="turn-1:1",eventId="c1",phase="commentary",text="第一句进度。\n"),
            ChatEvent("tool.started","agy-t",turnId="turn-1",itemId="tool-1",eventId="t1",title="run"),
            ChatEvent("message.delta","agy-t",turnId="turn-1",itemId="turn-1:2",eventId="c2",phase="commentary",text="完整最终答复。"),
            ChatEvent("message.delta","agy-t",turnId="turn-1",itemId="turn-1:final",eventId="f1",phase="final_answer",textComplete=true,text="第一句进度。\n完整最终答复。"),
            ChatEvent("turn.completed","agy-t",turnId="turn-1",eventId="end-1",status="completed"),
        )
        val timeline=nativeTimeline(agyEvents,"agy-t",running=false)
        val processMessages=timeline.flatMap{it.children}.filter{it.event.type=="message.delta"}.map{it.event.text}
        assertEquals(emptyList<String>(),processMessages)
        val answers=timeline.filter{it.event.type=="message.delta"&&it.event.phase=="final_answer"}.map{it.event.text}
        assertEquals(listOf("第一句进度。\n完整最终答复。"),answers)
    }
    @Test fun alreadyCoalescedHeadDropsTimedTrailingLiveFragmentsAndDeferredReasoning(){
        val coalesced=ChatEvent(
            type="message.delta",threadId="zcode-1",turnId="t1",itemId="t1:msg:4",eventId="m0",
            text="Radix Dialog 承担了焦点陷阱：\n\n",
            createdAt="2026-12-02T00:35:01.209Z",updatedAt="2026-12-02T00:35:03.896Z",
        )
        val f1=coalesced.copy(eventId="m1",text="ix Dialog ",createdAt="2026-12-02T00:35:01.592Z",updatedAt="")
        val f2=coalesced.copy(eventId="m2",text="承担了焦点陷阱：\n\n",createdAt="2026-12-02T00:35:03.896Z",updatedAt="")
        val newer=coalesced.copy(eventId="m3",text="下一段",createdAt="2026-12-02T00:35:05.000Z",updatedAt="")
        assertEquals(listOf(coalesced,newer),reconcileNativeHistory(listOf(coalesced,f1,f2,newer),listOf(coalesced),false))

        val r0=ChatEvent(type="reasoning.summary",threadId="agy-1",turnId="t2",itemId="t2:r:1",eventId="r0",title="先查",createdAt="2026-12-02T00:35:01.000Z")
        val r1=r0.copy(eventId="r1",title="后续")
        val rCoalesced=r0.copy(text="",detailsDeferred=true,updatedAt="2026-12-02T00:35:01.200Z")
        assertEquals(listOf(rCoalesced),reconcileNativeHistory(listOf(r0,r1.copy(createdAt="2026-12-02T00:35:01.200Z")),listOf(rCoalesced),false))
    }
}
