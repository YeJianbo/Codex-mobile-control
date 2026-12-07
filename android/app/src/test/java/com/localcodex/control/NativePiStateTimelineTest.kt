package com.localcodex.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// Pi publishes its native queue and the thinking level it is actually running
// with. These pin that the Android timeline keeps both as their own rows (not
// dropped, and not mistaken for tool activity), and that a guided message keeps
// the flag its bubble badge reads.
class NativePiStateTimelineTest {
    @Test fun nativeTextKeepsItsTypeBeforeToolsAndAfterCompletion(){
        val thread="pi-fold"
        val middle=ChatEvent("message.delta",thread,eventId="middle",turnId="one",itemId="m",text="Let me inspect the panel geometry before calling the tool.")
        val events=listOf(ChatEvent("turn.started",thread,eventId="start",turnId="one"),middle,
            ChatEvent("tool.started",thread,eventId="tool",turnId="one",itemId="call",title="PowerShell",command="inspect"))
        val active=nativeTimeline(events,thread,running=true)
        assertEquals(middle.text,active.single{it.event.type=="message.delta"}.event.text)
        assertTrue(active.none{it.event.type=="process.running"})
        val final=middle.copy(eventId="final",itemId="final",text="最终结果",phase="final_answer")
        val finished=nativeTimeline(events+final+ChatEvent("turn.completed",thread,eventId="end",turnId="one",status="completed"),thread)
        assertEquals(listOf(middle.text,final.text),finished.filter{it.event.type=="message.delta"}.map{it.event.text})
        assertTrue(finished.single{it.children.isNotEmpty()}.children.none{it.event.type=="message.delta"})
        val reply=finished.single{it.event.text==final.text}
        assertTrue(reply.copyable)
        assertEquals(middle.text+"\n\n"+final.text,reply.copyText)
    }

    @Test fun nativeTextStreamsWithoutWaitingForAStageLabel(){
        val thread="pi-fold"
        val text=ChatEvent("message.delta",thread,eventId="m",itemId="m",text="正在检查")
        val pending=nativeTimeline(listOf(text),thread,running=true).single()
        assertEquals("message.delta",pending.event.type)
        assertEquals(text.text,pending.event.text)
        assertTrue(pending.children.isEmpty())
        assertEquals(text.text,nativeTimeline(listOf(text),thread).single{it.event.type=="message.delta"}.event.text)
        assertEquals(text.text,nativeTimeline(listOf(text.copy(phase="final_answer")),thread,running=true).single().event.text)
        val events=listOf(text.copy(phase="commentary"),ChatEvent("tool.started",thread,eventId="tool",itemId="call"))
        assertEquals("commentary",nativeTimeline(events,thread,running=true).first().event.phase)
        assertTrue(nativeTimeline(events,thread,running=true).none{it.children.isNotEmpty()})
    }
    @Test fun nativeQueueAndThinkingLevelStayVisibleRows() {
        val events = listOf(
            ChatEvent("turn.started", "pi-1"),
            ChatEvent("queue.updated", "pi-1", steering = listOf(NativeQueueRow("改方向", "m1")), followUp = listOf(NativeQueueRow("再说一句"))),
            ChatEvent("thinking.level", "pi-1", thinkingLevel = "high"),
        )
        val timeline = nativeTimeline(events, "pi-1")
        assertTrue("queue.updated must reach the timeline", timeline.any { it.event.type == "queue.updated" })
        assertTrue("thinking.level must reach the timeline", timeline.any { it.event.type == "thinking.level" })
        // A queue snapshot is state, not a tool: it must not create an activity row.
        // (Only activity events are passed here, which is what the timeline does.)
        assertTrue("queue must not look like a tool", nativeActivityItems(events.filter { it.type in setOf("tool.started", "tool.output", "tool.completed", "queue.updated", "thinking.level") }).isEmpty())
        assertEquals(listOf("改方向"), timeline.first { it.event.type == "queue.updated" }.event.steering.map { it.text })
        assertEquals("high", timeline.first { it.event.type == "thinking.level" }.event.thinkingLevel)
    }

    @Test fun guidedMessageKeepsItsDeliveryFlag() {
        val guided = ChatEvent("user.message", "pi-1", text = "改为检查错误处理", steer = true)
        val queued = ChatEvent("user.message", "pi-1", text = "稍后执行", status = "queued")
        assertTrue(guided.steer)
        assertEquals("queued", queued.status)
    }

    @Test fun structuredToolDetailsAreShownInTheExpandableBody() {
        val started = ChatEvent("tool.started", "pi-1", itemId = "t1", title = "截图")
        val ended = ChatEvent("tool.completed", "pi-1", itemId = "t1", title = "截图", status = "ok", toolDetails = "{\"width\":800}")
        val items = nativeActivityItems(listOf(started, ended))
        assertEquals(1, items.size)
        assertTrue("structured details must survive into the body", items[0].detail.contains("width"))
    }
}
