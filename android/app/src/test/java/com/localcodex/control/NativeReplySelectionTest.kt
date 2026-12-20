package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test
import kotlinx.coroutines.runBlocking
import androidx.compose.ui.text.TextRange

class NativeReplySelectionTest {
    @Test fun resumedSubagentCallbackSeparatesAnswersButActiveGuidanceDoesNot(){
        fun events(resumed:Boolean)=buildList{
            add(ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"))
            add(ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"))
            add(ChatEvent(type="message.delta",threadId="t",eventId="a",itemId="a",turnId="one",text="原回复",phase="final_answer"))
            if(resumed){
                add(ChatEvent(type="turn.completed",threadId="t",turnId="one",status="completed",createdAt="2026-11-15T01:00:01Z"))
                add(ChatEvent(type="turn.started",threadId="t",turnId="two",createdAt="2026-11-15T01:00:02Z"))
            }
            add(ChatEvent(type="tool.completed",threadId="t",eventId="cb",itemId="subagent-notification:child",turnId=if(resumed)"two" else "one",steer=!resumed,
                messageSource=NativeMessageSource(kind="thread",name="子代理",threadId="child",resumed=resumed),createdAt="2026-11-15T01:00:03Z"))
            add(ChatEvent(type="message.delta",threadId="t",eventId="b",itemId="b",turnId=if(resumed)"two" else "one",text="后续回复",phase="final_answer"))
            add(ChatEvent(type="turn.completed",threadId="t",turnId=if(resumed)"two" else "one",status="completed",createdAt="2026-11-15T01:00:04Z"))
        }
        val resumed=nativeTimeline(events(true),"t")
        assertEquals(1,resumed.count{it.event.type=="subagent.resumed"})
        assertEquals("原回复",nativeReplySelection(resumed,resumed.single{it.event.itemId=="a"}.key)?.document)
        assertEquals("后续回复",nativeReplySelection(resumed,resumed.single{it.event.itemId=="b"}.key)?.document)
        assertNull(resumed.single{it.event.itemId=="b"}.retryPrompt)
        val active=nativeTimeline(events(false),"t")
        assertFalse(active.any{it.event.type=="subagent.resumed"})
        val ordinary=events(true).map{if(it.eventId=="cb")it.copy(itemId="other-thread",messageSource=NativeMessageSource(kind="thread",name="其他任务")) else it}
        assertFalse(nativeTimeline(ordinary,"t").any{it.event.type=="subagent.resumed"})
    }

    private fun wakeEvents(vararg receipts:ChatEvent)=buildList{
        add(ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"))
        add(ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"))
        add(ChatEvent(type="message.delta",threadId="t",eventId="a",itemId="a",turnId="one",text="原回复",phase="final_answer"))
        add(ChatEvent(type="turn.completed",threadId="t",turnId="one",status="completed",createdAt="2026-11-15T01:00:01Z"))
        add(ChatEvent(type="turn.started",threadId="t",turnId="two",createdAt="2026-11-15T01:00:02Z"))
        addAll(receipts)
        add(ChatEvent(type="message.delta",threadId="t",eventId="b",itemId="b",turnId="two",text="后续回复",phase="final_answer"))
        add(ChatEvent(type="turn.completed",threadId="t",turnId="two",status="completed",createdAt="2026-11-15T01:00:04Z"))
    }

    @Test fun replayedWakeReceiptKeepsOneDividerAndTheNotificationStatus(){
        val wrapper="<subagent_notification>{\"agent_id\":\"child\",\"agent_name\":\"Pi Savant\",\"status\":{\"completed\":\"done\"}}</subagent_notification>"
        val blocks=nativeTimeline(wakeEvents(
            ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="two",text=wrapper,
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
            // Same receipt replayed by an envelope that reports an error: it must
            // not add a second divider or turn the return into a failure.
            ChatEvent(type="tool.completed",threadId="t",eventId="n2",itemId="subagent-notification:child",turnId="two",title="子代理执行失败",status="error",
                detail="MCP envelope said error",messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
        ),"t")
        val dividers=blocks.filter{it.event.type=="subagent.resumed"}
        assertEquals(1,dividers.size)
        assertEquals("ok",dividers.single().event.status)
        assertEquals(listOf("child"),nativeSubagentReceiptTargets(dividers.single().event).map{it.threadId})
        assertEquals("Pi Savant",nativeSubagentReceiptTargets(dividers.single().event).single().name)
    }

    @Test fun twoSubagentsReturningInOneWakeTurnShareOneDivider(){
        val blocks=nativeTimeline(wakeEvents(
            ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:a",turnId="two",
                text="<subagent_notification>{\"agent_id\":\"a\",\"agent_name\":\"Reviewer\",\"status\":{\"completed\":\"ok\"}}</subagent_notification>",
                messageSource=NativeMessageSource(kind="thread",name="Reviewer",threadId="a",resumed=true),createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n2",itemId="subagent-notification:b",turnId="two",title="子代理已完成",status="ok",
                messageSource=NativeMessageSource(kind="thread",name="Builder",threadId="b",resumed=true),createdAt="2026-11-15T01:00:03Z"),
        ),"t")
        val divider=blocks.single{it.event.type=="subagent.resumed"}
        val targets=nativeSubagentReceiptTargets(divider.event)
        assertEquals(setOf("a","b"),targets.map{it.threadId}.toSet())
        assertEquals(setOf("Reviewer","Builder"),targets.map{it.name}.toSet())
    }

    @Test fun resumedMarkerWithoutAnEndedParentKeepsAnInlineReceipt(){
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"),
            ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="one",title="子代理已完成",status="ok",
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
        ),"t")
        assertFalse(blocks.any{it.event.type=="subagent.resumed"})
        val entry=blocks.single{it.event.itemId=="subagent-notification:child"}
        assertEquals("tool.completed",entry.event.type)
        assertTrue(entry.activities.isEmpty())
    }

    @Test fun receiptResultTextIsNotAFailureSignal(){
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"),
            ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="one",title="子代理已完成",status="ok",
                detail="{\"error\":\"tests failed\",\"exitCode\":1}",
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child"),createdAt="2026-11-15T01:00:03Z"),
        ),"t")
        val entry=blocks.single{it.event.itemId=="subagent-notification:child"}
        val item=nativeActivityItems(listOf(entry.event)).single()
        assertEquals("ok",item.status)
        assertEquals(NativeToolLifecycle.OK,item.parsed.state)
        assertEquals("",item.error)
        val subagent=nativeParseSubagentDetail(prepareNativeActivityDetail(item))
        assertEquals("child",subagent.childThreadId)
        assertEquals("",subagent.rawOutput)
    }

    @Test fun realFailureAndStopKeepTheirOwnReceiptLabels(){
        fun status(wrapperStatus:String):String{
            val blocks=nativeTimeline(wakeEvents(
                ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="two",
                    text="<subagent_notification>{\"agent_id\":\"child\",\"status\":{\"$wrapperStatus\":\"reason\"}}</subagent_notification>",
                    messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
            ),"t")
            return blocks.single{it.event.type=="subagent.resumed"}.event.status
        }
        assertEquals("error",status("errored"))
        assertEquals("stopped",status("interrupted"))
        assertEquals("ok",status("completed"))
    }

    private fun processReceiptActivities(blocks:List<NativeBlock>)=blocks
        .flatMap{block->if(block.event.type=="process.completed")block.children.flatMap{it.activities}
            else listOfNotNull(block.event.takeIf{it.type=="tool.completed"})}
        .filter{it.itemId.startsWith("subagent-notification:")}

    @Test fun processCopyThenWakeCopyOfSameReceiptShowsOneTerminalCard(){
        val result="构建通过，测试全绿"
        val wrapper="<subagent_notification>{\"agent_id\":\"child\",\"status\":{\"completed\":\"$result\"}}</subagent_notification>"
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"),
            ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"),
            // Live copy: in-turn process receipt with the plain result.
            ChatEvent(type="tool.completed",threadId="t",eventId="n0",itemId="subagent-notification:child",turnId="one",title="子代理已完成",status="ok",detail=result,createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="a",itemId="a",turnId="one",text="原回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="one",status="completed",createdAt="2026-11-15T01:00:04Z"),
            ChatEvent(type="turn.started",threadId="t",turnId="two",createdAt="2026-11-15T01:00:05Z"),
            // History/wake copy of the same receipt: wrapper form, resumed.
            ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="two",text=wrapper,
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="b",itemId="b",turnId="two",text="后续回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="two",status="completed",createdAt="2026-11-15T01:00:06Z"),
        ),"t")
        val dividers=blocks.filter{it.event.type=="subagent.resumed"}
        assertEquals(1,dividers.size)
        assertEquals("ok",dividers.single().event.status)
        assertEquals(listOf("child"),nativeSubagentReceiptTargets(dividers.single().event).map{it.threadId})
        assertEquals(result,nativeSubagentReceiptResult(dividers.single().event))
        assertTrue(processReceiptActivities(blocks).isEmpty())
    }

    @Test fun wakeCopyThenLaterProcessCopyOfSameReceiptShowsOneTerminalCard(){
        val result="构建通过，测试全绿"
        val wrapper="<subagent_notification>{\"agent_id\":\"child\",\"status\":{\"completed\":\"$result\"}}</subagent_notification>"
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"),
            ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="a",itemId="a",turnId="one",text="原回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="one",status="completed",createdAt="2026-11-15T01:00:01Z"),
            ChatEvent(type="turn.started",threadId="t",turnId="two",createdAt="2026-11-15T01:00:02Z"),
            ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="two",text=wrapper,
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="b",itemId="b",turnId="two",text="后续回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="two",status="completed",createdAt="2026-11-15T01:00:04Z"),
            // The in-turn copy surfaces only after a later refresh, labelled
            // with a later turn but carrying the same receipt time/result.
            ChatEvent(type="turn.started",threadId="t",turnId="three",createdAt="2026-11-15T01:00:07Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n2",itemId="subagent-notification:child",turnId="three",title="子代理已完成",status="ok",detail=result,createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="c",itemId="c",turnId="three",text="第三轮回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="three",status="completed",createdAt="2026-11-15T01:00:08Z"),
        ),"t")
        assertEquals(1,blocks.count{it.event.type=="subagent.resumed"})
        assertTrue(processReceiptActivities(blocks).isEmpty())
    }

    @Test fun sameChildReceiptsInDifferentTurnsAreNotMerged(){
        val blocks=nativeTimeline(listOf(
            ChatEvent(type="user.message",threadId="t",eventId="u",text="问题"),
            ChatEvent(type="turn.started",threadId="t",turnId="one",createdAt="2026-11-15T01:00:00Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="one",title="子代理已完成",status="ok",detail="第一轮结果",createdAt="2026-11-15T01:00:01Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="a",itemId="a",turnId="one",text="第一轮回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="one",status="completed",createdAt="2026-11-15T01:00:02Z"),
            ChatEvent(type="turn.started",threadId="t",turnId="two",createdAt="2026-11-15T01:00:03Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="n2",itemId="subagent-notification:child",turnId="two",title="子代理执行失败",status="error",detail="第二轮错误原因",createdAt="2026-11-15T01:00:04Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="b",itemId="b",turnId="two",text="第二轮回复",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",turnId="two",status="completed",createdAt="2026-11-15T01:00:05Z"),
        ),"t")
        val receipts=processReceiptActivities(blocks)
        assertEquals(2,receipts.size)
        assertEquals(setOf("ok","error"),receipts.map{it.status}.toSet())
        assertEquals(setOf("子代理已完成","子代理执行失败"),receipts.map{it.title}.toSet())
    }

    @Test fun stoppedWakeReceiptKeepsStoppedStyleAndPlainResult(){
        val blocks=nativeTimeline(wakeEvents(
            ChatEvent(type="user.message",threadId="t",eventId="n1",itemId="subagent-notification:child",turnId="two",
                text="<subagent_notification>{\"agent_id\":\"child\",\"status\":{\"interrupted\":\"用户停止了子代理\"}}</subagent_notification>",
                messageSource=NativeMessageSource(kind="thread",name="Pi Savant",threadId="child",resumed=true),createdAt="2026-11-15T01:00:03Z"),
        ),"t")
        val divider=blocks.single{it.event.type=="subagent.resumed"}
        assertEquals("stopped",divider.event.status)
        assertEquals("子代理已停止",divider.event.text)
        assertEquals("用户停止了子代理",nativeSubagentReceiptResult(divider.event))
        assertTrue(processReceiptActivities(blocks).isEmpty())
    }
    @Test fun preparationKeepsMarkdownAnchorsAndRepeatedSegmentOffsets()=runBlocking{
        val source="**重复正文**\n\n**重复正文**"
        val prepared=prepareNativeTextSelection(source,"**重复正文**","**重复正文**\n\n".length)
        assertEquals("重复正文\n\n重复正文",prepared.plain)
        assertEquals(TextRange(6,10),prepared.selection)
        val code=prepareNativeTextSelection("**正文**\n\n导入 `proxy-groups` 和 `rules`。","proxy-groups",null)
        assertEquals("正文\n\n导入 proxy-groups 和 rules。",code.plain)
        assertEquals("proxy-groups",code.plain.substring(code.selection.min,code.selection.max))
    }
    @Test fun longMarkdownConversionKeepsTheEndOfTheReply(){
        val source="## 标题\n\n段落 **加粗** 和 `code`。\n\n".repeat(4000)+"**最后选择段**"
        val started=System.nanoTime()
        val plain=nativeSelectablePlainText(source)
        val elapsed=(System.nanoTime()-started)/1_000_000.0
        println("isolatedSelectionParse chars=${source.length} millis=$elapsed")
        assertTrue(plain.endsWith("最后选择段"));assertFalse(plain.contains("**"));assertTrue(plain.contains("code"))
    }
    @Test fun selectionStaysInOneReplyAndLocatesRepeatedTextAfterAnOperation(){
        fun event(type:String,id:String,text:String="",phase:String="")=ChatEvent(type=type,threadId="t",eventId=id,itemId=id,text=text,phase=phase)
        val timeline=nativeTimeline(listOf(
            event("user.message","u1","用户气泡一"),event("turn.started","s1"),
            event("message.delta","a1","重复正文",phase="final_answer"),event("tool.started","tool","工具私有输出"),
            event("message.delta","a2","重复正文",phase="final_answer"),event("turn.completed","e1"),
            event("user.message","u2","用户气泡二"),event("turn.started","s2"),
            event("message.delta","b1","第二轮正文"),event("turn.completed","e2")
        ),"t")
        val process=timeline.single{it.event.type=="process.completed"}
        val first=timeline.single{it.event.itemId=="a1"}
        val conclusion=timeline.single{it.event.itemId=="a2"}
        val next=timeline.single{it.event.itemId=="b1"}
        val chosen=checkNotNull(nativeReplySelection(timeline,conclusion.key))
        assertEquals("重复正文\n\n重复正文",chosen.document)
        assertEquals("重复正文".length+2,chosen.blockStart)
        assertEquals("重复正文",chosen.blockText)
        val fromFirst=checkNotNull(nativeReplySelection(timeline,first.key))
        assertEquals(chosen.document,fromFirst.document)
        assertEquals(0,fromFirst.blockStart)
        assertEquals("第二轮正文",nativeReplySelection(timeline,next.key)?.document)
        assertNull(nativeReplySelection(timeline,timeline.first().key))
        assertNull(nativeReplySelection(timeline,process.key))
        assertNull(nativeReplySelection(timeline,process.children.single{it.activities.isNotEmpty()}.key))
        assertFalse(chosen.document.contains("工具私有输出"))
    }

    @Test fun foldedIntermediateBodyStaysOutOfFinalSelectionAndCopy(){
        fun event(type:String,id:String,text:String="")=ChatEvent(type=type,threadId="t",eventId=id,itemId=id,text=text)
        val timeline=nativeTimeline(listOf(
            event("user.message","u","问题"),event("turn.started","s"),
            event("message.delta","a0","折叠正文"),event("tool.started","tool","工具输出"),
            event("message.delta","a1","最终正文"),event("turn.completed","e")
        ),"t")
        val process=timeline.single{it.event.type=="process.completed"}
        val folded=process.children.single{it.event.itemId=="a0"}
        val final=timeline.single{it.event.itemId=="a1"}
        val chosen=checkNotNull(nativeReplySelection(timeline,final.key))
        assertEquals("最终正文",chosen.document)
        assertFalse(chosen.document.contains("折叠正文"))
        assertNull(nativeReplySelection(timeline,folded.key))
        assertTrue(final.copyable)
        assertEquals("最终正文",final.copyText)
        assertFalse(final.copyText.contains("折叠正文"))
        assertFalse(folded.copyable)
    }

    @Test fun selectionKeepsRunningSegmentsInOrderWithoutIncludingReasoningOrTools(){
        fun event(type:String,id:String,text:String="")=ChatEvent(type=type,threadId="t",eventId=id,itemId=id,text=text)
        val timeline=nativeTimeline(listOf(
            event("user.message","u","用户正文"),event("turn.started","s"),
            event("message.delta","a1","**第一段**"),event("reasoning.summary","r","内部思考"),
            event("tool.started","tool","工具输出"),event("message.delta","a2","后续段落")
        ),"t",running=true)
        assertFalse(timeline.any{it.event.type=="process.completed"})
        val chosen=checkNotNull(nativeReplySelection(timeline,timeline.single{it.event.itemId=="a2"}.key))
        assertEquals("**第一段**\n\n后续段落",chosen.document)
        assertEquals("**第一段**".length+2,chosen.blockStart)
        assertNull(nativeReplySelection(timeline,"missing"))
    }
}
