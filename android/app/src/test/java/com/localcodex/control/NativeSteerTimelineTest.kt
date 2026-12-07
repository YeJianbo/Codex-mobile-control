package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/** Guidance into a running turn must not manufacture a second ending for it. */
class NativeSteerTimelineTest {
    private fun user(text:String,turn:String,steer:Boolean=false,id:String="u-$text")=
        ChatEvent(type="user.message",threadId="t",turnId=turn,text=text,eventId=id,steer=steer,createdAt="2026-11-09T16:00:00Z")

    @Test fun steeredMessageDoesNotEndTheTurnItRedirects(){
        val events=listOf(
            user("第一条", "turn-1"),
            ChatEvent(type="turn.started",threadId="t",turnId="turn-1",eventId="s-1",createdAt="2026-11-09T16:00:01Z"),
            ChatEvent(type="message.delta",threadId="t",turnId="turn-1",itemId="p-1",text="正在处理",eventId="d-1",createdAt="2026-11-09T16:00:02Z"),
            user("改为这样", "turn-1", steer=true, id="u-steer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="turn-1",status="completed",eventId="c-1",createdAt="2026-11-09T16:05:00Z"),
        )
        val blocks=nativeTimeline(events,"t",running=false)
        // The steer bubble is rendered as its own message.
        assertTrue(blocks.any{it.event.type=="user.message"&&it.event.text=="改为这样"})
        // And no synthetic "ended" row is attached to the turn it only redirected.
        assertFalse(blocks.any{it.event.type=="run.ended"})
    }

    @Test fun anOrdinaryFollowUpStillGetsItsOwnTurnEnding(){
        val events=listOf(
            user("第一条", "turn-1"),
            ChatEvent(type="turn.started",threadId="t",turnId="turn-1",eventId="s-1",createdAt="2026-11-09T16:00:01Z"),
            ChatEvent(type="message.delta",threadId="t",turnId="turn-1",itemId="p-1",text="回答一",eventId="d-1",createdAt="2026-11-09T16:00:02Z"),
            ChatEvent(type="turn.completed",threadId="t",turnId="turn-1",status="completed",eventId="c-1",createdAt="2026-11-09T16:01:00Z"),
            user("第二条", "turn-2", id="u-2"),
            ChatEvent(type="turn.started",threadId="t",turnId="turn-2",eventId="s-2",createdAt="2026-11-09T16:02:00Z"),
            ChatEvent(type="turn.completed",threadId="t",turnId="turn-2",status="completed",eventId="c-2",createdAt="2026-11-09T16:03:00Z"),
        )
        val blocks=nativeTimeline(events,"t",running=false)
        assertTrue(blocks.any{it.event.type=="user.message"&&it.event.text=="第二条"})
        // A turn with no answer at all still reports where it ended.
        assertTrue(blocks.any{it.event.type=="run.ended"})
    }
}
