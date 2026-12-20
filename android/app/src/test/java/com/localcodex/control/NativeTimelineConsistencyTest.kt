package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/**
 * Item-4 acceptance: one real event sequence must produce the same process
 * nodes whether it arrives live, is reloaded from history, or is re-merged
 * after a reconnect. Duplicates must not double-count, and late results must
 * not reopen a finished turn.
 */
class NativeTimelineConsistencyTest {
    private fun seq(vararg events: ChatEvent) = events.toList()

    @Test fun liveReceiptKeepsItsPlaceAcrossNewerHistoryAndEventualReplay(){
        val user=ChatEvent(type="user.message",threadId="t",eventId="history:u",text="检查",createdAt="2026-12-13T01:00:00Z")
        val receipt=ChatEvent(type="tool.completed",threadId="t",eventId="live:r",turnId="turn",itemId="subagent-notification:a",title="子代理已完成",detail="构建通过",createdAt="2026-12-13T01:00:01Z")
        val later=ChatEvent(type="tool.completed",threadId="t",eventId="history:x",turnId="turn",itemId="tool-x",title="检查输出",createdAt="2026-12-13T01:00:03Z")
        var events=seq(user,receipt)
        repeat(3){
            events=reconcileNativeHistory(events,seq(user,later),hasMore=false)
            assertEquals(seq(user,receipt,later),events)
        }
        val replay=seq(user,receipt.copy(eventId="history:r"),later)
        assertEquals(replay,reconcileNativeHistory(events,replay,hasMore=false))
    }

    @Test fun aFinalAnswerDiffReceiptDoesNotCreateATrailingOperationWhileTheEndMarkerLags(){
        val changes=listOf(NativeFileChange("a.kt",2,1),NativeFileChange("b.kt",3,0))
        val events=seq(
            ChatEvent(type="user.message",threadId="t",eventId="prompt",text="修复"),
            ChatEvent(type="turn.started",threadId="t",eventId="start",turnId="one",createdAt="2026-11-14T15:18:00Z"),
            ChatEvent(type="tool.completed",threadId="t",eventId="tool",turnId="one",itemId="edit",title="编辑文件"),
            ChatEvent(type="user.message",threadId="t",eventId="clarification",text="手机 App：模型回复重复",createdAt="2026-11-14T15:37:25Z"),
            ChatEvent(type="message.delta",threadId="t",eventId="answer",itemId="reply",phase="final_answer",text="修复完成",textComplete=true,createdAt="2026-11-14T15:37:38Z"),
            ChatEvent(type="diff.updated",threadId="t",eventId="receipt",turnId="one",fileChanges=changes,detailsDeferred=true,createdAt="2026-11-14T15:37:38.104Z"),
        )
        for(running in listOf(true,false)){
            val rows=nativeTimeline(events,"t",running=running)
            val afterAnswer=rows.drop(rows.indexOfLast{it.event.eventId=="answer"}+1)
            val afterClarification=rows.drop(rows.indexOfLast{it.event.eventId=="clarification"}+1)
            assertFalse("文件汇总回执不应增加操作或用时入口",afterClarification.any{it.event.type!="files.summary"&&(it.activities.isNotEmpty()||it.event.type=="process.completed")})
            if(!running)assertEquals(changes,afterAnswer.single{it.event.type=="files.summary"}.event.fileChanges)
            else assertFalse(afterAnswer.any{it.event.type=="files.summary"})
        }
        val closed=nativeTimeline(events+ChatEvent(type="turn.completed",threadId="t",eventId="end",turnId="one",status="completed"),"t")
        assertEquals(1,closed.count{it.event.type=="files.summary"})
        assertEquals(changes,closed.single{it.event.type=="files.summary"}.event.fileChanges)
    }

    @Test fun closedAnswerSurvivesLateRowsAndTheNextPrompt() {
        val closed = seq(
            ChatEvent(type="user.message",threadId="t",eventId="u1",text="First"),
            ChatEvent(type="turn.started",threadId="t",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="t",eventId="a1",turnId="one",text="Finished",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",eventId="e1",turnId="one",status="completed",createdAt="2026-11-13T20:07:11.400Z"),
        )
        val late = ChatEvent(type="model.changed",threadId="t",eventId="model",fromModel="old",toModel="new")
        val next = seq(
            ChatEvent(type="turn.started",threadId="t",eventId="s2",turnId="two"),
            ChatEvent(type="user.message",threadId="t",eventId="u2",turnId="two",text="Continue"),
            ChatEvent(type="message.delta",threadId="t",eventId="a2",turnId="two",text="Working",phase="commentary"),
        )
        for (events in listOf(closed,closed+late,closed+late+next)) {
            val answer=nativeTimeline(events,"t",running=events.last().eventId=="a2").single{it.event.text=="Finished"}
            assertTrue("A new turn must not remove completed answer actions",answer.copyable)
            assertEquals("2026-11-13T20:07:11.400Z",answer.endedAt)
        }
    }

    @Test fun closedAnswerKeepsItsReceiptWhileAnInternalContinuationIsRunning() {
        val events=seq(
            ChatEvent(type="user.message",threadId="t",eventId="u1",text="Check"),
            ChatEvent(type="turn.started",threadId="t",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="t",eventId="a1",turnId="one",text="Finished",phase="final_answer"),
            ChatEvent(type="turn.completed",threadId="t",eventId="e1",turnId="one",status="completed",createdAt="2026-11-13T20:07:11.400Z"),
            ChatEvent(type="turn.started",threadId="t",eventId="s2",turnId="callback"),
            ChatEvent(type="tool.completed",threadId="t",eventId="cb",turnId="callback",title="Subagent result"),
            ChatEvent(type="message.delta",threadId="t",eventId="a2",turnId="callback",text="Still generating"),
        )
        val blocks=nativeTimeline(events,"t",running=true)
        val answer=blocks.single{it.event.text=="Finished"}
        assertTrue(answer.copyable)
        assertEquals("2026-11-13T20:07:11.400Z",answer.endedAt)
        assertEquals("Finished",answer.copyText)
        assertFalse(blocks.single{it.event.text=="Still generating"}.copyable)
    }

    @Test fun progressStaysVisibleWhileRunningAndFoldsAfterCompletion() {
        val progress = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "p1", itemId = "p1", turnId = "turn-1", text = "Waiting for build", phase = "commentary"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "p2", itemId = "p2", turnId = "turn-1", text = "Waiting for tests", phase = "commentary"),
        )
        val running = nativeTimeline(progress, "t", running = true)
        assertTrue(running.none { it.event.type == "process.running" })
        assertEquals(listOf("Waiting for build", "Waiting for tests"), running.map { it.event.text })
        val finished = nativeTimeline(progress + seq(
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f", itemId = "final", turnId = "turn-1", text = "Build and tests passed", phase = "final_answer"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "completed"),
        ), "t")
        assertEquals(2, finished.single { it.event.type == "process.completed" }.children.size)
        assertEquals("Build and tests passed", finished.single { it.event.type == "message.delta" }.event.text)
    }

    @Test fun failureAndPendingApprovalRemainOutsideFoldedProgress() {
        val blocks = nativeTimeline(seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "p", itemId = "p", turnId = "turn-1", text = "Waiting for build", phase = "commentary"),
            ChatEvent(type = "approval.requested", threadId = "t", eventId = "a", turnId = "turn-1", text = "Permission required"),
            ChatEvent(type = "error", threadId = "t", eventId = "err", turnId = "turn-1", text = "Build failed"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "error", text = "Build failed"),
        ), "t")
        assertEquals("Waiting for build", blocks.single { it.event.type == "process.completed" }.children.single().event.text)
        assertTrue(blocks.any { it.event.type == "approval.requested" })
        assertTrue(blocks.any { it.event.type == "error" })
        assertTrue(blocks.none { it.event.type == "message.delta" })
    }

    @Test fun lateToolReceiptAndReasoningSnapshotUpdateTheirOriginalRows() {
        val blocks = nativeTimeline(seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "ts", itemId = "call", turnId = "turn-1", toolName = "exec_command", command = "npm test"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "p", itemId = "p", turnId = "turn-1", text = "Waiting for tests", phase = "commentary"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "te", itemId = "call", turnId = "turn-1", status = "ok"),
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "r1", itemId = "reason", turnId = "turn-1", text = "Checking"),
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "r2", itemId = "reason", turnId = "turn-1", text = "Checking results", textComplete = true),
        ), "t", running = true)
        val children = blocks
        val tools = children.filter { it.activities.any { event -> event.itemId == "call" } }
        assertEquals(1, tools.size)
        assertEquals(listOf("tool.started", "tool.completed"), tools.single().activities.map { it.type })
        val reasoning = children.flatMap { it.activities }.filter { it.type == "reasoning.summary" }
        assertEquals("Checking results", reasoning.single().text)
    }

    @Test fun liveAndHistoryProduceTheSameProcessNodes() {
        val live = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "live:start", turnId = "turn-1"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:say", itemId = "say", turnId = "turn-1", text = "先看代码"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "live:tool-start", itemId = "read", turnId = "turn-1", title = "Read"),
            ChatEvent(type = "tool.output", threadId = "t", eventId = "live:tool-out", itemId = "read", turnId = "turn-1", text = "file body"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "live:tool-end", itemId = "read", turnId = "turn-1", status = "ok"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:final", itemId = "final", turnId = "turn-1", text = "结论"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "live:done", turnId = "turn-1", status = "completed"),
        )
        // The same turn as it comes back from native history: new ids, same content.
        val history = live.map { it.copy(eventId = it.eventId.replace("live:", "history:t:session:"), textComplete = it.type == "message.delta") }
        val liveBlocks = nativeTimeline(live, "t")
        val historyBlocks = nativeTimeline(history, "t")
        assertEquals(
            liveBlocks.map { it.event.type to it.event.text },
            historyBlocks.map { it.event.type to it.event.text },
        )
        // The tool work is folded into the process summary in both, not lost.
        assertEquals(
            liveBlocks.flatMap { it.children }.flatMap { it.activities }.map { it.itemId }.filter { it == "read" },
            historyBlocks.flatMap { it.children }.flatMap { it.activities }.map { it.itemId }.filter { it == "read" },
        )
    }

    @Test fun duplicateDeliveryDoesNotCreateASecondCard() {
        val tool = ChatEvent(type = "tool.completed", threadId = "t", eventId = "tool-1", itemId = "read", title = "Read", status = "ok")
        val once = nativeTimeline(seq(tool), "t")
        val twice = nativeTimeline(seq(tool, tool), "t")
        assertEquals(once.map { it.key }, twice.map { it.key })
    }

    @Test fun lateToolResultUpdatesTheSameNodeAndDoesNotReopenTheTurn() {
        val running = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "ts", itemId = "read", turnId = "turn-1", title = "Read"),
        )
        val late = ChatEvent(type = "tool.completed", threadId = "t", eventId = "te", itemId = "read", turnId = "turn-1", status = "ok")
        val done = ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "completed")
        val afterLateResult = nativeTimeline(running + late + done, "t")
        val noLate = nativeTimeline(running + done, "t")
        // Same node identity whether or not the result arrived before the end.
        assertEquals(noLate.map { it.key }, afterLateResult.map { it.key })
    }

    @Test fun parallelToolsKeepTheirOwnIdentityAndOrder() {
        val events = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "tool-a", turnId = "turn-1", title = "A"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "b1", itemId = "tool-b", turnId = "turn-1", title = "B"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "b2", itemId = "tool-b", turnId = "turn-1", status = "ok"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "a2", itemId = "tool-a", turnId = "turn-1", status = "ok"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "completed"),
        )
        // A turn with no reply text is not folded, so its operation segment stays
        // at the top level; a folded turn keeps it under children.
        val blocks = nativeTimeline(events, "t")
        val ids = blocks.flatMap { if (it.children.isEmpty()) listOf(it) else it.children }
            .flatMap { it.activities }
            .map { it.itemId }
        assertEquals(listOf("tool-a", "tool-b"), ids.distinct())
        // Both parallel calls survive: neither overwrote the other.
        assertEquals(4, ids.size)
    }

    @Test fun failedTurnShowsItsReasonAndKeepsInterruptedQuiet() {
        val base = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "m", itemId = "m", turnId = "turn-1", text = "开始"),
        )
        val failed = nativeTimeline(base + ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "error", text = "rate limited"), "t")
        val failure = failed.filter { it.event.type == "turn.completed" }
        assertEquals(1, failure.size)
        assertEquals("rate limited", failure.single().event.text)
        val interrupted = nativeTimeline(base + ChatEvent(type = "turn.completed", threadId = "t", eventId = "e2", turnId = "turn-1", status = "interrupted", text = "stopped"), "t")
        assertTrue("主动停止不应显示为失败", interrupted.none { it.event.type == "turn.completed" })
    }

    @Test fun liveStreamingAndHistoryMatchWhenMergingMultiItemReplyAndSeparatingSubagentCallbacks() {
        val live = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "live:u1", text = "开始"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "live:s1", turnId = "turn-main"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "live:wait", itemId = "wait-call", turnId = "turn-main", title = "子代理", detail = "agent-1 completed: 构建通过"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:a1", itemId = "a1", turnId = "turn-main", text = "已验证完成。"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:a2", itemId = "a2", turnId = "turn-main", text = "所有测试通过。", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "live:e1", turnId = "turn-main", status = "completed"),
            // A delayed callback turn with identical already-read result stays in the same logical reply group.
            ChatEvent(type = "turn.started", threadId = "t", eventId = "live:s2", turnId = "turn-cb1"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "live:n1", itemId = "subagent-notification:agent-1", turnId = "turn-cb1", title = "子代理已完成", status = "ok", detail = "agent-1 completed: 构建通过"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:b1", itemId = "b1", turnId = "turn-cb1", text = "这是延迟回执，主轮已处理。"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "live:e2", turnId = "turn-cb1", status = "completed"),
            // A second callback turn also belongs to the same logical reply group without extra copy actions or artificial badges.
            ChatEvent(type = "turn.started", threadId = "t", eventId = "live:s3", turnId = "turn-cb2"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "live:n2", itemId = "subagent-notification:agent-2", turnId = "turn-cb2", title = "子代理已完成", status = "ok", detail = "agent-2 completed: lint ok", messageSource = NativeMessageSource(kind = "thread", name = "审查助手", threadId = "agent-2")),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:c1", itemId = "c1", turnId = "turn-cb2", text = "第二路子代理检查完成。"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "live:e3", turnId = "turn-cb2", status = "completed"),
        )
        val history = live.map {
            it.copy(
                eventId = it.eventId.replace("live:", "history:t:session:"),
                textComplete = it.type == "message.delta",
            )
        }
        val liveBlocks = nativeTimeline(live, "t")
        val historyBlocks = nativeTimeline(history, "t")
        assertEquals(liveBlocks.map { it.event.type to it.event.text }, historyBlocks.map { it.event.type to it.event.text })
        val replies = historyBlocks.filter { it.event.type == "message.delta" }
        assertEquals(3, replies.size)
        assertEquals(listOf("turn-main", "turn-cb1", "turn-cb2"), replies.map { it.event.turnId })
        assertEquals("已验证完成。\n\n所有测试通过。", replies[0].event.text)
        assertEquals(1, historyBlocks.count { it.copyable })
        assertTrue(replies.last().copyable)
        assertEquals("已验证完成。\n\n所有测试通过。\n\n这是延迟回执，主轮已处理。\n\n第二路子代理检查完成。", replies.last().copyText)
        assertEquals(1, replies.map { it.replyScope }.distinct().size)
        val processes = historyBlocks.filter { it.event.type == "process.completed" }
        assertEquals(1, processes.size)
        val processActivities = processes.single().children.flatMap { it.activities }
        assertEquals(listOf("wait-call"), processActivities.map { it.itemId })
        val receipts = historyBlocks.filter { isNativeSubagentReceipt(it.event) }
        assertEquals(listOf("subagent-notification:agent-1", "subagent-notification:agent-2"), receipts.map { it.event.itemId })
        assertTrue(receipts.all { it.activities.isEmpty() && it.children.isEmpty() })
        assertTrue(processActivities.none { it.title.contains("重复子代理通知") })
        assertFalse(processes.single().event.title.contains("重复子代理通知"))
        assertFalse(processes.single().event.title.contains("子代理回调"))
    }

    @Test fun logicalReplyGroupsSplitOnlyOnVisibleUserScheduleOrExternalSourceAndCopyOnlyGroupFinalReplies() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "第一问"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "t1", createdAt = "2026-11-13T10:00:00Z"),
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "r1", itemId = "r1", turnId = "t1", text = "内部思考"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "c1", itemId = "c1", turnId = "t1", text = "过程中间话", phase = "commentary"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "tool1", itemId = "tool1", turnId = "t1", title = "读取文件"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "f1", turnId = "t1", text = "完全一致的结论", phase = "final_answer"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "t1", status = "completed", createdAt = "2026-11-13T10:00:10Z"),
            // Internal callback turn without a new user.message keeps the same group and preserves identical text.
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s2", turnId = "t2", createdAt = "2026-11-13T10:00:11Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "n1", itemId = "subagent-notification:a1", turnId = "t2", title = "子代理已完成"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f2", itemId = "f2", turnId = "t2", text = "完全一致的结论", phase = "final_answer"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e2", turnId = "t2", status = "completed", createdAt = "2026-11-13T10:00:20Z"),
            // Second real user message starts a second group.
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", text = "第二问"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s3", turnId = "t3"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f3", itemId = "f3", turnId = "t3", text = "第二组回答"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e3", turnId = "t3", status = "completed"),
            // Scheduled trigger starts a third group.
            ChatEvent(type = "user.message", threadId = "t", eventId = "u3", text = "定时巡检", messageSource = NativeMessageSource(kind = "schedule", name = "定时任务", automationId = "auto-1")),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s4", turnId = "t4"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f4", itemId = "f4", turnId = "t4", text = "定时任务结果"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e4", turnId = "t4", status = "completed"),
        )
        val blocks = nativeTimeline(events, "t")
        val copyables = blocks.filter { it.copyable }
        assertEquals(3, copyables.size)
        assertEquals("完全一致的结论\n\n完全一致的结论", copyables[0].copyText)
        assertFalse(copyables[0].copyText.contains("过程中间话"))
        assertFalse(copyables[0].copyText.contains("内部思考"))
        assertEquals("第二组回答", copyables[1].copyText)
        assertEquals("定时任务结果", copyables[2].copyText)
        assertEquals(3, blocks.filter { it.event.type == "message.delta" }.map { it.replyScope }.distinct().size)
        val firstProcess = blocks.single { it.event.type == "process.completed" }
        assertTrue(firstProcess.event.title.startsWith("用时 20秒"))
        assertTrue(firstProcess.children.any { it.event.type == "message.delta" && it.event.phase == "commentary" && it.replyScope.isEmpty() })
        assertEquals(listOf("t1", "t2"), blocks.filter { it.event.type == "message.delta" && it.replyScope == copyables[0].replyScope }.map { it.event.turnId })
    }

    @Test fun scheduledWakeDoesNotExtendThePreviousReplyDuration() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u", text = "原问题", createdAt = "2026-12-06T14:05:18.996Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "original", createdAt = "2026-12-06T14:05:18.996Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "work", itemId = "work", turnId = "original", title = "检查"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "f1", turnId = "original", text = "原回复", phase = "final_answer"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "original", status = "completed", createdAt = "2026-12-06T14:11:33.110Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "live:s2", turnId = "wake", createdAt = "2026-12-07T00:09:46.260Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "history:s2", turnId = "wake", createdAt = "2026-12-07T00:09:46.272Z", messageSource = NativeMessageSource(kind = "schedule", name = "定时任务")),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "check", itemId = "check", turnId = "wake", title = "定时回查"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f2", itemId = "f2", turnId = "wake", text = "回查结果", phase = "final_answer"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e2", turnId = "wake", status = "completed", createdAt = "2026-12-07T00:10:43.458Z"),
        )
        val completed = nativeTimeline(events, "t")
        assertEquals(listOf("用时 6分 14秒", "用时 57秒"), completed.filter { it.event.type == "process.completed" }.map { it.event.title })
        assertEquals(listOf("原回复", "回查结果"), completed.filter { it.copyable }.map { it.copyText })
        val duringWake = nativeTimeline(events.dropLast(1), "t", running = true)
        assertEquals("用时 6分 14秒", duringWake.single { it.event.type == "process.completed" }.event.title)
        assertEquals("2026-12-06T14:11:33.110Z", duringWake.single { it.copyable }.endedAt)
    }

    @Test fun finalReplyWithoutPhaseBeforeTrailingDiffStaysOutsideWhileCommentaryRemainsFolded() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "改一下并检查"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-11-13T10:00:00Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "c1", itemId = "c1", turnId = "turn-1", text = "明确过程说明", phase = "commentary"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", itemId = "tool-1", turnId = "turn-1", title = "运行命令"),
            ChatEvent(type = "context.compaction", threadId = "t", eventId = "cmp1", itemId = "cmp-1", turnId = "turn-1", status = "ok", text = "摘要"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2", itemId = "tool-2", turnId = "turn-1", title = "运行命令"),
            ChatEvent(type = "file.changed", threadId = "t", eventId = "fc1", itemId = "fc-1", turnId = "turn-1", files = listOf("a.kt"), diff = "--- a/a.kt\n+++ b/a.kt\n@@ -1 +1 @@\n-old\n+new"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "final", itemId = "msg-final", turnId = "turn-1", text = "最终修复完成。"),
            ChatEvent(type = "diff.updated", threadId = "t", eventId = "d1", turnId = "turn-1", activityGroupId = "diff-grp", diff = "--- a/a.kt\n+++ b/a.kt\n@@ -1 +1 @@\n-old\n+new"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T10:05:00Z"),
        )
        val blocks = nativeTimeline(events, "t")
        assertEquals(listOf("user.message", "process.completed", "message.delta", "files.summary"), blocks.map { it.event.type })
        val process = blocks[1]
        assertTrue(process.event.title.startsWith("用时 5分 0秒"))
        assertTrue(process.children.any { it.event.type == "context.compaction" })
        assertTrue(process.children.any { it.event.type == "message.delta" && it.event.text == "明确过程说明" })
        assertEquals("最终修复完成。", blocks[2].event.text)
        assertTrue(blocks[2].copyable)
        assertEquals("最终修复完成。", blocks[2].copyText)
    }

    @Test fun answeredQuestionMovesIntoProcessDetailWhilePendingApprovalAndErrorStayOutside() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "开始"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", itemId = "tool-1", title = "检查"),
            ChatEvent(type = "approval.requested", threadId = "t", eventId = "q1", approvalId = "desktop-question:call-1", approvalType = "question", detail = """{"questions":[{"id":"0","question":"是否继续？"}]}"""),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2", itemId = "tool-2", title = "继续"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", questionReplyId = "call-1", text = "继续"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t3", itemId = "tool-3", title = "执行"),
            ChatEvent(type = "approval.requested", threadId = "t", eventId = "ap-pending", approvalId = "ap-pending", approvalType = "command", title = "需要确认", detail = "rm -rf build"),
            ChatEvent(type = "error", threadId = "t", eventId = "err-1", text = "执行中断"),
        )
        val blocks = nativeTimeline(events, "t")
        // First group has only 1 process block (with the answered question inside it, not splitting into 2 headers)
        val firstUserIdx = blocks.indexOfFirst { it.event.eventId == "u1" }
        val secondUserIdx = blocks.indexOfFirst { it.event.eventId == "u2" }
        val group1 = blocks.subList(firstUserIdx + 1, secondUserIdx)
        assertEquals(listOf("process.completed"), group1.map { it.event.type })
        assertTrue(group1.single().children.any { it.event.type == "approval.requested" && it.event.approvalId == "desktop-question:call-1" })
        // Second group keeps pending approval and error outside
        val group2 = blocks.subList(secondUserIdx + 1, blocks.size)
        assertEquals(listOf("process.completed", "approval.requested", "error"), group2.map { it.event.type })
    }

    @Test
    fun identicalRepliesAcrossDifferentUsersAndDifferentItemsArePreserved() {
        val sharedBody = "确认：这是两轮不同回复但内容完全相同的正文，长度超过二十四个字符。"
        val events = listOf(
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", text = "第一次提问"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "history:a1", turnId = "t1", itemId = "item-1", text = sharedBody, textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "history:c1", turnId = "t1", status = "completed"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "live:u2", text = "第二次提问"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "live:a2", turnId = "t2", itemId = "item-2", text = sharedBody, textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "live:c2", turnId = "t2", status = "completed"),
        )
        val blocks = nativeTimeline(events, "t")
        val replies = blocks.filter { it.event.type == "message.delta" }
        assertEquals(2, replies.size)
        assertEquals(listOf("item-1", "item-2"), replies.map { it.event.itemId })
        assertEquals(listOf(sharedBody, sharedBody), replies.map { it.event.text })
    }

    @Test
    fun internalNotificationEnvelopeContinuesGroupWithActivitiesWhileQuotedPromptAndSubagentDelegationStartNewGroups() {
        val pureEnvelope = "<subagent_notification>{\"agent_id\":\"worker-1\",\"status\":{\"completed\":\"已完成\"}}</subagent_notification>"
        val quotedText = "$pureEnvelope\n请根据上面结果继续修改"
        val events = listOf(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "主提问"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "tool1", itemId = "call-1", title = "读取文件"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "cb1", turnId = "turn-cb1", text = pureEnvelope),
            ChatEvent(type = "user.message", threadId = "t", eventId = "cb2", turnId = "turn-cb2", text = "子代理回调原文详情", messageSource = NativeMessageSource(kind = "subagent_notification", name = "helper")),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "a1", turnId = "turn-cb2", itemId = "m1", text = "第一组完整答复", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "done1", turnId = "turn-cb2", status = "completed"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2-quote", text = quotedText),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "a2", itemId = "m2", text = "第二组针对引用回复", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "done2", status = "completed"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u3-subagent", subagent = true, text = "外部委派子代理新任务"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "a3", itemId = "m3", text = "第三组外部委派回复", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "done3", status = "completed"),
        )
        val blocks = nativeTimeline(events, "t")
        assertEquals(listOf("主提问", quotedText, "外部委派子代理新任务"), blocks.filter { it.event.type == "user.message" }.map { it.event.text })
        assertEquals(3, blocks.count { it.copyable })
        val firstProcess = blocks[1]
        assertEquals("process.completed", firstProcess.event.type)
        val activities = firstProcess.children.flatMap { it.activities }
        assertEquals(listOf("call-1"), activities.map { it.itemId })
        val receipts = blocks.filter { isNativeSubagentReceipt(it.event) }.map { it.event }
        assertEquals(listOf("cb1", "cb2"), receipts.map { it.eventId })
        assertTrue(receipts.first().detail.contains("worker-1"))
        assertEquals("子代理回调原文详情", nativeSubagentReceiptResult(receipts.last()))
    }

    @Test
    fun userGroupStartTimePreservedAcrossInternalCallbacksAndRunningCompactionShowsHeaderTitle() {
        val completedEvents = listOf(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", createdAt = "2026-11-13T10:00:00Z", text = "开始复杂排查"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-11-13T10:00:02Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", turnId = "turn-1", itemId = "tool-1", title = "读取配置"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T10:08:00Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s2", turnId = "turn-cb", createdAt = "2026-11-13T10:08:02Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "cb", turnId = "turn-cb", text = "<subagent_notification>{\"agent_id\":\"worker-1\",\"status\":{\"completed\":\"done\"}}</subagent_notification>"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "m1", turnId = "turn-cb", itemId = "reply-1", text = "汇总完成", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e2", turnId = "turn-cb", status = "completed", createdAt = "2026-11-13T10:15:31Z"),
        )
        val completedBlocks = nativeTimeline(completedEvents, "t")
        assertTrue(completedBlocks.single { it.event.type == "process.completed" }.event.title.startsWith("用时 15分 31秒"))

        val runningCompaction = listOf(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", createdAt = "2026-11-13T10:00:00Z", text = "压缩中"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", itemId = "tool-1", title = "读取文件"),
            ChatEvent(type = "context.compaction", threadId = "t", eventId = "c1", itemId = "c-1", status = "running"),
        )
        val runningBlocks = nativeTimeline(runningCompaction, "t", running = true)
        assertTrue(runningBlocks.none { it.event.type == "process.running" })
        assertEquals("running",runningBlocks.single { it.event.type == "context.compaction" }.event.status)
    }

    @Test fun finalAnswerInLaterNativeTurnStillCountsTowardGroupDuration() {
        // 前一个原生 slice 有工具，后一个 slice 只有最终正文：入口标题必须覆盖到
        // 最终正文的生成时间，不能停留在前一个 slice 的结束时间。
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "排查问题", createdAt = "2026-11-13T10:00:00Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-11-13T10:00:02Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a", turnId = "turn-1", title = "运行命令", createdAt = "2026-11-13T10:01:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "a2", itemId = "call-a", turnId = "turn-1", status = "ok", createdAt = "2026-11-13T10:01:30Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T10:02:00Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s2", turnId = "turn-2", createdAt = "2026-11-13T10:02:02Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "msg-1", turnId = "turn-2", text = "结论正文", phase = "final_answer", textComplete = true, createdAt = "2026-11-13T10:08:00Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e2", turnId = "turn-2", status = "completed", createdAt = "2026-11-13T10:08:30Z"),
        )
        val blocks = nativeTimeline(events, "t")
        val entry = blocks.single { it.event.type == "process.completed" }
        assertTrue("终局组以整组结束时间计时，覆盖最终正文生成时间", entry.event.title.startsWith("用时 8分 30秒"))
        assertEquals(listOf("call-a"), entry.children.flatMap { it.activities }.map { it.itemId }.distinct())
        assertEquals("结论正文", blocks.single { it.event.type == "message.delta" }.event.text)
    }

    @Test fun onlyValidInternalNotificationsAreHiddenFromUserQueue() {
        val notification="<subagent_notification>{\"agent_id\":\"worker-1\",\"status\":{\"completed\":\"done\"}}</subagent_notification>"
        val rows=org.json.JSONArray().put(org.json.JSONObject().put("id","internal").put("text",notification))
            .put(org.json.JSONObject().put("id","user").put("text",notification+"\n请继续检查这个结果"))
            .put(org.json.JSONObject().put("id","ordinary").put("text","普通用户消息"))
        assertEquals(listOf("user","ordinary"),rows.toNativeQueueList().map{it.id})
        assertFalse(nativeInternalNotificationText("<subagent_notification>用户输入的普通文本</subagent_notification>"))
    }

    @Test fun outsideRowsAndTrailingActivityKeepOneProcessEntryPerReply() {
        // nxmod 实机回归（2026-11-13）：outside 行把前后两段过程活动隔开、正文后还有尾随活动时，
        // 同一逻辑回复只允许一个“用时”折叠入口；错误外显、正文外显、尾随活动并入同组。
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "不知道 你都测一下", createdAt = "2026-11-13T14:49:15.704Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a", title = "运行命令", createdAt = "2026-11-13T14:50:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "a2", itemId = "call-a", status = "ok", createdAt = "2026-11-13T14:51:00Z"),
            ChatEvent(type = "error", threadId = "t", eventId = "err-1", text = "探测命令失败", createdAt = "2026-11-13T14:51:30Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "c1", itemId = "call-c", title = "运行命令", createdAt = "2026-11-13T14:52:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "c2", itemId = "call-c", status = "ok", createdAt = "2026-11-13T14:52:30Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "msg-1", text = "第一段结论", phase = "final_answer", textComplete = true, createdAt = "2026-11-13T14:53:00Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "b1", itemId = "call-b", title = "运行命令", createdAt = "2026-11-13T14:54:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "b2", itemId = "call-b", status = "ok", createdAt = "2026-11-13T14:55:00Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e-h", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T14:57:24.793Z"),
            // 真机流里 history 与 live 各写一条同一 turnId 的 turn.completed。
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e-l", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T14:57:24.815Z"),
        )
        val blocks = nativeTimeline(events, "t")
        val entries = blocks.filter { it.event.type == "process.completed" }
        assertEquals("同一逻辑回复只允许一个过程入口", 1, entries.size)
        val foldedCalls = entries.single().children.flatMap { it.activities }.map { it.itemId }
        assertEquals("错误前后的活动与正文后尾随活动并入同一入口", listOf("call-a", "call-c", "call-b"), foldedCalls.distinct())
        assertEquals("最终正文外显", "第一段结论", blocks.single { it.event.type == "message.delta" }.event.text)
        assertTrue("真实错误保持外显", blocks.any { it.event.type == "error" && it.event.text == "探测命令失败" })
        assertTrue(entries.single().event.title.startsWith("用时 8分 9秒"))
    }

    @Test fun midTurnSteerJoinsTheRunningReplyWithoutSplittingIt() {
        // 引导 = 并入当前回复：steer 气泡留在原组内按事件顺序外显，不拆组、
        // 不重置计时——时长入口覆盖整个回复直到真正的轮次终点。
        val events = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s", turnId = "turn-1", createdAt = "2026-11-17T06:09:32Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "继续做", requestId = "r1", createdAt = "2026-11-17T06:09:33Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a", title = "运行命令", createdAt = "2026-11-17T06:10:00Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", text = "顺便看下时间线", steer = true, requestId = "r2", createdAt = "2026-11-17T06:10:30Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "a2", itemId = "call-a", status = "ok", createdAt = "2026-11-17T06:11:00Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "msg-1", text = "完成", phase = "final_answer", textComplete = true, createdAt = "2026-11-17T06:12:00Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e", turnId = "turn-1", status = "completed", createdAt = "2026-11-17T06:12:01Z"),
        )
        val blocks = nativeTimeline(events, "t")
        val entries = blocks.filter { it.event.type == "process.completed" }
        assertEquals("steer 不拆组：整个回复一个时长入口", 1, entries.size)
        // 时长入口覆盖整个回复：从 turn.started（06:09:32）到轮次终点（06:12:01）= 149 秒。
        assertTrue(entries.single().event.title.startsWith("用时 2分 29秒"))
        assertEquals("steer 气泡按事件顺序外显", "顺便看下时间线", blocks.single { it.event.type == "user.message" && it.event.steer }.event.text)
    }

    @Test fun midTurnSteerSplitsGroupsButNeverDoubleCountsDurations() {
        // 真实 nxmod 流：同一 turn 内用户中途追问；重复 turn.started/turn.completed 不得
        // 让任一组重复计时，前一组的入口也不能退化成“处理过程”。
        val events = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s-h", turnId = "turn-1", createdAt = "2026-11-13T14:44:44.976Z"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s-l", turnId = "turn-1", createdAt = "2026-11-13T14:44:45.014Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "排查问题", requestId = "r1", createdAt = "2026-11-13T14:44:45.099Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a", title = "运行命令", createdAt = "2026-11-13T14:47:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "a2", itemId = "call-a", status = "ok", createdAt = "2026-11-13T14:48:54.284Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", text = "不知道 你都测一下", createdAt = "2026-11-13T14:49:15.704Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "b1", itemId = "call-b", title = "运行命令", createdAt = "2026-11-13T14:55:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "b2", itemId = "call-b", status = "ok", createdAt = "2026-11-13T14:56:00Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "msg-1", text = "三条路径都通过", phase = "final_answer", textComplete = true, createdAt = "2026-11-13T14:57:24.748Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e-h", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T14:57:24.793Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e-l", turnId = "turn-1", status = "completed", createdAt = "2026-11-13T14:57:24.815Z"),
        )
        val blocks = nativeTimeline(events, "t")
        val entries = blocks.filter { it.event.type == "process.completed" }
        assertEquals("steer 是真实用户消息，拆成两组各一个入口", 2, entries.size)
        assertTrue("第一组覆盖 turn 开始到最后一次活动，不再显示“处理过程”", entries[0].event.title.startsWith("用时 4分 9秒"))
        assertTrue("第二组从追问到 turn 完成", entries[1].event.title.startsWith("用时 8分 9秒"))
        assertEquals("最终正文外显", "三条路径都通过", blocks.last { it.event.type == "message.delta" }.event.text)
    }

    @Test fun compactGroupAndNewUserMessageNeverDoubleCountOrLeakOldToolsToNewTurn() {
        val previous = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", requestId = "r1", text = "检查旧问题", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "rs1", title = "先看代码", text = "先看代码", createdAt = "2026-11-14T01:00:05Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", itemId = "call-1", title = "读取文件", createdAt = "2026-11-14T01:00:10Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2", itemId = "call-1", status = "ok", createdAt = "2026-11-14T01:00:12Z"),
            ChatEvent(type = "file.changed", threadId = "t", eventId = "f1", itemId = "call-1", files = listOf("a.kt"), createdAt = "2026-11-14T01:00:13Z"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "m1-live", itemId = "msg-1", text = "旧轮结论", phase = "final_answer", textComplete = true, createdAt = "2026-11-14T01:00:20Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "end1-live", turnId = "turn-1", status = "completed", createdAt = "2026-11-14T01:00:21Z"),
        )
        val incoming = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", requestId = "r1", text = "检查旧问题", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(
                type = "reasoning.summary",
                threadId = "t",
                eventId = "rs1",
                title = "先看代码",
                activityGroupId = "rs1|f1",
                activitySummary = "先看代码",
                activityCount = 2,
                fileChanges = listOf(NativeFileChange("a.kt", 1, 0)),
                createdAt = "2026-11-14T01:00:05Z",
                updatedAt = "2026-11-14T01:00:13Z",
            ),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "history:m1", itemId = "msg-1", text = "旧轮结论", phase = "final_answer", textComplete = true, createdAt = "2026-11-14T01:00:20Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "history:end1", turnId = "turn-1", status = "completed", createdAt = "2026-11-14T01:00:21Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", requestId = "r2", text = "公网请求记录404", createdAt = "2026-11-14T01:01:00Z"),
        )
        val merged = reconcileNativeHistory(previous, incoming, hasMore = false)
        assertEquals("不应保留被 compact 覆盖的旧 live 工具/文件/结束事件", 0, merged.count { it.eventId in setOf("t1", "t2", "f1", "end1-live") })
        val u2Index = merged.indexOfFirst { it.eventId == "u2" }
        assertTrue("新消息 u2 后不应出现任何旧操作", merged.drop(u2Index + 1).isEmpty())
        val blocks = nativeTimeline(merged, "t", running = true)
        val newUserBlockIndex = blocks.indexOfFirst { it.event.eventId == "u2" }
        assertTrue("新消息后面不应有任何旧块或旧文件汇总", blocks.drop(newUserBlockIndex + 1).isEmpty())
        val oldAnswer = blocks.single { it.event.type == "message.delta" }
        assertTrue("旧轮回复复制保留", oldAnswer.copyable)
        assertEquals("旧轮结束时间保留", "2026-11-14T01:00:21Z", oldAnswer.endedAt)
    }

    @Test fun missingTurnIdLateReceiptAndFileChangesStayInOriginalTurnAcrossUserMessage() {
        val events = seq(
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", requestId = "r1", text = "第一轮", createdAt = "2026-11-14T01:00:01Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", turnId = "turn-1", itemId = "call-1", title = "运行命令", createdAt = "2026-11-14T01:00:02Z"),
            ChatEvent(type = "file.changed", threadId = "t", eventId = "f1", turnId = "turn-1", itemId = "call-1", files = listOf("a.kt"), createdAt = "2026-11-14T01:00:03Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "u2", requestId = "r2", text = "第二轮", createdAt = "2026-11-14T01:00:10Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2", turnId = "", itemId = "call-1", status = "ok", createdAt = "2026-11-14T01:00:11Z"),
        )
        val blocks = nativeTimeline(events, "t", running = true)
        val u2Index = blocks.indexOfFirst { it.event.eventId == "u2" }
        assertTrue("u2 应在时间线中", u2Index >= 0)
        assertTrue("迟到无 turnId 的 tool.completed 不应在新消息下面建卡", blocks.drop(u2Index + 1).none { it.event.itemId == "call-1" || it.activities.any { a -> a.itemId == "call-1" } })
        assertTrue("第一轮的文件汇总不得泄漏到第二轮下面", blocks.drop(u2Index + 1).none { it.event.type == "files.summary" })
        assertTrue("原工具的文件回执应留在 u2 之前", blocks.take(u2Index).any { block -> block.activities.any { it.eventId == "f1" } })
        assertTrue("本轮仍在运行，steer 消息不应提前生成文件汇总", blocks.none { it.event.type == "files.summary" })
    }

    @Test fun hydratedCompactGroupDeduplicatesOverlappingLiveTools() {
        val compact = ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "rs1", activityGroupId = "rs1|t2", activityCount = 1, createdAt = "2026-11-14T01:00:00Z")
        val overlapLive = ChatEvent(type = "tool.started", threadId = "t", eventId = "t1-live", itemId = "call-1", title = "读取文件", createdAt = "2026-11-14T01:00:01Z")
        val groupEvents = listOf(
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "rs1", title = "先看代码", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", turnId = "turn-1", itemId = "call-1", title = "读取文件", createdAt = "2026-11-14T01:00:01Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2", turnId = "", itemId = "call-1", status = "ok", createdAt = "2026-11-14T01:00:02Z"),
        )
        val hydrated = hydrateNativeActivities(
            events = listOf(compact, overlapLive),
            groups = mapOf(("t" to "rs1|t2") to groupEvents),
            details = emptyMap(),
        )
        val items = nativeActivityItems(hydrated)
        assertEquals("去重且无 turnId 回执合并后应为 1 个摘要 + 1 个工具", 2, items.size)
        assertEquals(listOf("reasoning.summary", "tool.started"), items.map { it.type })
    }

    @Test fun compactCoverageNeverDropsHistoryPrefixOrOtherTurnLiveEvents() {
        val previous = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u0", requestId = "r0", text = "更早分页问题", createdAt = "2026-11-14T00:50:00Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t0", itemId = "call-0", title = "分页旧操作", createdAt = "2026-11-14T00:50:05Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t0-end", itemId = "call-0", status = "ok", createdAt = "2026-11-14T00:50:06Z"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", requestId = "r1", text = "窗口内问题", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", itemId = "call-1", title = "当前轮操作", createdAt = "2026-11-14T01:00:05Z"),
        )
        val incoming = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", requestId = "r1", text = "窗口内问题", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(
                type = "tool.started",
                threadId = "t",
                eventId = "t1",
                itemId = "call-1",
                activityGroupId = "t1|t1-end",
                activityCount = 1,
                createdAt = "2026-11-14T01:00:05Z",
                updatedAt = "2026-11-14T01:00:10Z",
            ),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "history:e1", turnId = "turn-1", status = "completed", createdAt = "2026-11-14T01:00:15Z"),
        )
        val merged = reconcileNativeHistory(previous, incoming, hasMore = true)
        assertTrue("分页前缀里的旧轮操作 t0 不得被后续新轮 compact 全局截断误删", merged.any { it.eventId == "t0" })
        assertTrue("分页前缀里的旧轮结束 t0-end 不得被误删", merged.any { it.eventId == "t0-end" })
    }

    @Test fun compactWithoutUpdatedAtOrTimestampsRespectsLocalIdentityBoundaries() {
        val previous = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", requestId = "r1", text = "运行中", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", itemId = "call-1", createdAt = "2026-11-14T01:00:05Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t2-new", itemId = "call-2", createdAt = "2026-11-14T01:00:20Z"),
        )
        val incomingRunningNoUpdatedAt = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "history:u1", requestId = "r1", text = "运行中", createdAt = "2026-11-14T01:00:00Z"),
            ChatEvent(
                type = "tool.started",
                threadId = "t",
                eventId = "t1",
                itemId = "call-1",
                activityGroupId = "t1|t1-end",
                activityCount = 1,
                createdAt = "2026-11-14T01:00:05Z",
            ),
        )
        val mergedRunning = reconcileNativeHistory(previous, incomingRunningNoUpdatedAt, hasMore = false)
        assertTrue("老 server 无 updatedAt 且同轮仍在进行时，新 live 工具 t2-new 必须保留", mergedRunning.any { it.eventId == "t2-new" })

        val timelessPrevious = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", requestId = "r1", text = "无时间轮"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a2-extra", itemId = "call-b"),
        )
        val timelessIncoming = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", requestId = "r1", text = "无时间轮"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "a1", itemId = "call-a", activityGroupId = "a1|a1-end", activityCount = 1),
        )
        val mergedTimeless = reconcileNativeHistory(timelessPrevious, timelessIncoming, hasMore = false)
        assertTrue("无时间戳时仅匹配端点身份，同轮其他工具 a2-extra 不被误删", mergedTimeless.any { it.eventId == "a2-extra" })
    }

    @Test fun crossTurnReusedItemIdIsNeverSwallowedDuringHydrationOrGrouping() {
        val u1 = ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "第一轮")
        val compact1 = ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "rs1", activityGroupId = "rs1|t1-end", activityCount = 1)
        val u2 = ChatEvent(type = "user.message", threadId = "t", eventId = "u2", text = "第二轮")
        val secondTurnTool = ChatEvent(type = "tool.started", threadId = "t", eventId = "t2-start", turnId = "turn-2", itemId = "call-1", title = "第二轮同名工具")
        val secondTurnEnd = ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2-end", turnId = "turn-2", itemId = "call-1", status = "ok")
        val group1 = listOf(
            ChatEvent(type = "reasoning.summary", threadId = "t", eventId = "rs1", turnId = "turn-1", title = "第一轮思考"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1-start", turnId = "turn-1", itemId = "call-1", title = "第一轮同名工具"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1-end", turnId = "turn-1", itemId = "call-1", status = "ok"),
        )
        val hydrated = hydrateNativeActivities(
            events = listOf(u1, compact1, u2, secondTurnTool, secondTurnEnd),
            groups = mapOf(("t" to "rs1|t1-end") to group1),
            details = emptyMap(),
        )
        assertTrue("第二轮复用 call-1 的 t2-start 不得被第一轮 compact 组吞掉", hydrated.any { it.eventId == "t2-start" })
        val items = nativeActivityItems(hydrated)
        val toolItems = items.filter { it.type == "tool.started" }
        assertEquals("两轮复用同一 itemId 应保留各自工具条目", 2, toolItems.size)
        assertEquals(listOf("第一轮同名工具", "第二轮同名工具"), toolItems.map { it.title })
    }

    @Test fun expandedCompactGroupAndLoadedDetailsKeepExactOperationCount12() {
        val groupEvents = (1..12).flatMap { idx ->
            val call = "call-$idx"
            listOf(
                ChatEvent(type = "tool.started", threadId = "t", eventId = "s-$idx", turnId = "turn-1", itemId = call, title = "操作$idx"),
                ChatEvent(type = "tool.output", threadId = "t", eventId = "o-$idx", turnId = "", itemId = call, text = "输出$idx"),
                ChatEvent(type = "tool.completed", threadId = "t", eventId = "e-$idx", turnId = "", commandId = call, itemId = "", status = "ok"),
            )
        }
        val compact = ChatEvent(
            type = "tool.started",
            threadId = "t",
            eventId = "s-1",
            turnId = "turn-1",
            activityGroupId = "s-1|e-12",
            activityCount = 12,
            detailsDeferred = true,
        )
        // 1) 收起态计数为 12，且界面标题一致
        assertEquals(12, compact.activityCount)
        assertEquals("12 项操作", nativeActivitySummary(listOf(compact)))
        // 2) 加载组详情展开后，tool.output / tool.completed 不重复算作新操作，界面标题仍为 12
        val expanded = hydrateNativeActivities(listOf(compact), mapOf(("t" to "s-1|e-12") to groupEvents), emptyMap())
        val expandedItems = nativeActivityItems(expanded).filter { it.type != "reasoning.summary" }
        assertEquals("展开组详情后操作数必须仍为 12", 12, expandedItems.size)
        assertEquals("12 项操作", nativeActivitySummary(expanded))
        // 3) 加载每项 detail 后操作数与界面标题仍为 12
        val loadedDetails = groupEvents.associate { ev ->
            (ev.threadId to ev.eventId) to ev.copy(detailsDeferred = false, detail = "详细内容-${ev.eventId}")
        }
        val withDetails = hydrateNativeActivities(listOf(compact), mapOf(("t" to "s-1|e-12") to groupEvents), loadedDetails)
        val detailedItems = nativeActivityItems(withDetails).filter { it.type != "reasoning.summary" }
        assertEquals("加载每项 detail 后操作数必须仍为 12", 12, detailedItems.size)
        assertEquals("12 项操作", nativeActivitySummary(withDetails))
        // 4) 收起回 compact 状态操作数与界面标题仍为 12
        val collapsed = hydrateNativeActivities(listOf(compact), emptyMap(), emptyMap())
        assertEquals(12, collapsed.single().activityCount)
        assertEquals("12 项操作", nativeActivitySummary(collapsed))
    }

    @Test fun activitySummaryMatchesExpandedCountAcrossTurnReuseAndPlanDiffSnapshots() {
        val reusedAcrossTurns = listOf(
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1-s", turnId = "turn-1", itemId = "call-1", title = "第一轮"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1-e", turnId = "turn-1", itemId = "call-1", status = "ok"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t2-s", turnId = "turn-2", itemId = "call-1", title = "第二轮"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t2-e", turnId = "turn-2", itemId = "call-1", status = "ok"),
        )
        assertEquals(2, nativeActivityItems(reusedAcrossTurns).size)
        assertEquals("2 项操作", nativeActivitySummary(reusedAcrossTurns))

        val snapshots = listOf(
            ChatEvent(type = "plan.updated", threadId = "t", eventId = "p1", text = "计划 v1"),
            ChatEvent(type = "plan.updated", threadId = "t", eventId = "p2", text = "计划 v2"),
            ChatEvent(type = "diff.updated", threadId = "t", eventId = "d1", diff = "diff v1"),
            ChatEvent(type = "diff.updated", threadId = "t", eventId = "d2", diff = "diff v2"),
        )
        assertEquals(2, nativeActivityItems(snapshots).size)
        assertEquals("2 项操作", nativeActivitySummary(snapshots))
    }

    @Test fun mismatchedTurnCompletedDoesNotEndOpenTurnAndRunningTailHidesEndedBadge() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "开始"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-12-01T07:20:00Z"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "stale-end", turnId = "turn-old", status = "completed", createdAt = "2026-12-01T07:20:01Z"),
            ChatEvent(type = "tool.started", threadId = "t", eventId = "t1", itemId = "cmd", turnId = "turn-1", title = "运行命令"),
        )
        val liveBlocks = nativeTimeline(events, "t", running = true)
        assertTrue(liveBlocks.none { it.event.type == "run.ended" })
        assertTrue(liveBlocks.none { it.event.type == "process.completed" })

        val finishedProcessOnly = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "检查"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1", createdAt = "2026-12-01T07:20:00Z"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", itemId = "cmd", turnId = "turn-1", title = "运行命令", status = "ok"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "turn-1", status = "completed", createdAt = "2026-12-01T07:28:20Z"),
        )
        val collapsed = nativeTimeline(finishedProcessOnly, "t", running = false)
        assertTrue(collapsed.none { it.event.type == "run.ended" })
        val process = collapsed.single { it.event.type == "process.completed" }
        assertEquals("2026-12-01T07:28:20Z", process.endedAt)
    }

    @Test fun processCompletedSitsBeforeFinalAnswerEvenWhenAnswerArrivesFirst() {
        val events = seq(
            ChatEvent(type = "user.message", threadId = "t", eventId = "u1", text = "提问"),
            ChatEvent(type = "turn.started", threadId = "t", eventId = "s1", turnId = "turn-1"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "f1", itemId = "ans", turnId = "turn-1", text = "最终答复", phase = "final_answer"),
            ChatEvent(type = "tool.completed", threadId = "t", eventId = "t1", itemId = "cmd", turnId = "turn-1", title = "验证工具", status = "ok"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "e1", turnId = "turn-1", status = "completed"),
        )
        val blocks = nativeTimeline(events, "t", running = false)
        val processIdx = blocks.indexOfFirst { it.event.type == "process.completed" }
        val finalIdx = blocks.indexOfFirst { it.event.type == "message.delta" }
        assertTrue(processIdx in 0 until finalIdx)
    }

    @Test fun unphasedHarnessSegmentsFoldIntermediatesAcrossPiZCodeAndOpenCodeShapes() {
        // Live ACP shapes carry no phase on any harness: Pi, ZCode and OpenCode
        // all stream text segments (the segment id grows after a tool) through
        // the same gateway events, so the shared timeline folds the segment
        // spoken before the tool, keeps the last segment as the answer, and
        // replays the same split from history.
        fun sequence(thread:String,firstItem:String,lastItem:String):List<ChatEvent> = listOf(
            ChatEvent(type="user.message",threadId=thread,eventId="u1",text="检查面板"),
            ChatEvent(type="turn.started",threadId=thread,eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId=thread,eventId="m0",turnId="one",itemId=firstItem,text="中间说明"),
            ChatEvent(type="tool.started",threadId=thread,eventId="t0",turnId="one",itemId="call-1",title="read",command="panel.kt"),
            ChatEvent(type="tool.completed",threadId=thread,eventId="t1",turnId="one",itemId="call-1",status="ok"),
            ChatEvent(type="message.delta",threadId=thread,eventId="m1",turnId="one",itemId=lastItem,text="最终结论"),
            ChatEvent(type="turn.completed",threadId=thread,eventId="e1",turnId="one",status="completed"),
        )
        val shapes=listOf(
            Triple("pi-harness","one:reply:0","one:reply:1"),
            Triple("zcode-harness","one:step-1:0","one:step-2:1"),
            Triple("opencode-harness","one:chunk-1:0","one:chunk-2:1"),
        )
        for((thread,firstItem,lastItem) in shapes){
            val events=sequence(thread,firstItem,lastItem)
            val finished=nativeTimeline(events,thread)
            assertEquals("$thread top level",listOf("user.message","process.completed","message.delta"),finished.map{it.event.type})
            val process=finished[1]
            assertEquals("$thread process order",listOf("message.delta","tool.started"),process.children.map{it.event.type})
            assertEquals("中间说明",process.children.first().event.text)
            assertTrue("$thread intermediate has no reply scope",process.children.first().replyScope.isEmpty())
            assertEquals("最终结论",finished.last().event.text)
            assertEquals("最终结论",finished.last().copyText)
            assertEquals(1,finished.count{it.copyable})
            val history=events.map{it.copy(eventId="history:t:session:"+it.eventId,textComplete=it.type=="message.delta"||it.textComplete)}
            val replayed=nativeTimeline(history,thread)
            assertEquals(finished.map{it.event.type to it.event.text},replayed.map{it.event.type to it.event.text})
            assertEquals(process.children.map{it.event.type to it.event.text},replayed[1].children.map{it.event.type to it.event.text})
        }
    }

    @Test fun zcodeNativeHistoryStepsFoldCommentaryAndKeepTheLastStepAsAnswer() {
        // ZCode native replay marks every model step but the last as commentary
        // and leaves the answer step unphased; the timeline keeps that split.
        val thread="zcode-native"
        val events=listOf(
            ChatEvent(type="user.message",threadId=thread,eventId="zcode-history:s:u1",text="检查面板"),
            ChatEvent(type="turn.started",threadId=thread,eventId="zcode-history:s:s1",turnId="turn-1"),
            ChatEvent(type="message.delta",threadId=thread,eventId="zcode-history:s:p1",turnId="turn-1",itemId="p1",phase="commentary",text="先看代码",textComplete=true),
            ChatEvent(type="tool.started",threadId=thread,eventId="zcode-history:s:p2:start",turnId="turn-1",itemId="call-1",title="read"),
            ChatEvent(type="tool.completed",threadId=thread,eventId="zcode-history:s:p2:end",turnId="turn-1",itemId="call-1",status="ok"),
            ChatEvent(type="message.delta",threadId=thread,eventId="zcode-history:s:p3",turnId="turn-1",itemId="p3",text="已完成检查",textComplete=true),
            ChatEvent(type="turn.completed",threadId=thread,eventId="zcode-history:s:e1",turnId="turn-1",status="completed"),
        )
        val blocks=nativeTimeline(events,thread)
        assertEquals(listOf("user.message","process.completed","message.delta"),blocks.map{it.event.type})
        assertEquals(listOf("先看代码"),blocks[1].children.filter{it.event.type=="message.delta"}.map{it.event.text})
        assertEquals("已完成检查",blocks.last().event.text)
        assertEquals("已完成检查",blocks.last().copyText)
    }

    @Test fun unphasedMultiSegmentFinalWithoutContinuedWorkIsNotFoldedToItsLastParagraph() {
        // Two unphased paragraphs of one answer separated only by a model switch:
        // no work continued after the first paragraph, so both stay outside and
        // both belong to the one copyable answer.
        val thread="pi-multi"
        val events=seq(
            ChatEvent(type="user.message",threadId=thread,eventId="u1",text="总结"),
            ChatEvent(type="turn.started",threadId=thread,eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId=thread,eventId="m0",turnId="one",itemId="one:reply:0",text="第一段结论"),
            ChatEvent(type="model.changed",threadId=thread,eventId="mc1",turnId="one",fromModel="model-a",toModel="model-b",text="模型切换：model-a → model-b"),
            ChatEvent(type="message.delta",threadId=thread,eventId="m1",turnId="one",itemId="one:reply:0b",text="第二段结论"),
            ChatEvent(type="turn.completed",threadId=thread,eventId="e1",turnId="one",status="completed"),
        )
        val blocks=nativeTimeline(events,thread)
        val replies=blocks.filter{it.event.type=="message.delta"}
        assertEquals(listOf("第一段结论","第二段结论"),replies.map{it.event.text})
        assertTrue(blocks.none{it.event.type=="process.completed"})
        assertEquals("第一段结论\n\n第二段结论",replies.last().copyText)
        assertEquals(1,blocks.count{it.copyable})
    }

    @Test fun unphasedTurnWithoutFinalTextKeepsItsLastTextVisibleOnError() {
        // The only unphased text of a failed turn is its last body: it stays
        // outside even though a tool ran after it, and the failure stays outside.
        val events=seq(
            ChatEvent(type="user.message",threadId="t",eventId="u1",text="检查"),
            ChatEvent(type="turn.started",threadId="t",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="t",eventId="m0",turnId="one",itemId="one:reply:0",text="开始检查"),
            ChatEvent(type="tool.started",threadId="t",eventId="t0",turnId="one",itemId="call-1",title="read"),
            ChatEvent(type="turn.completed",threadId="t",eventId="e1",turnId="one",status="error",text="限流失败"),
        )
        val blocks=nativeTimeline(events,"t")
        assertEquals(listOf("开始检查"),blocks.filter{it.event.type=="message.delta"}.map{it.event.text})
        val process=blocks.single{it.event.type=="process.completed"}
        assertTrue(process.children.none{it.event.type=="message.delta"})
        assertTrue(blocks.any{it.event.text=="限流失败"})
    }

    @Test fun unphasedInterruptedTurnFoldsEarlierSegmentsAndKeepsTheLastVisible() {
        val events=seq(
            ChatEvent(type="user.message",threadId="t",eventId="u1",text="检查"),
            ChatEvent(type="turn.started",threadId="t",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="t",eventId="m0",turnId="one",itemId="one:reply:0",text="第一段进度"),
            ChatEvent(type="tool.started",threadId="t",eventId="t0",turnId="one",itemId="call-1",title="read"),
            ChatEvent(type="message.delta",threadId="t",eventId="m1",turnId="one",itemId="one:reply:1",text="最后可见正文"),
            ChatEvent(type="turn.completed",threadId="t",eventId="e1",turnId="one",status="interrupted"),
        )
        val blocks=nativeTimeline(events,"t")
        assertEquals(listOf("最后可见正文"),blocks.filter{it.event.type=="message.delta"}.map{it.event.text})
        val process=blocks.single{it.event.type=="process.completed"}
        assertEquals(listOf("第一段进度"),process.children.filter{it.event.type=="message.delta"}.map{it.event.text})
        assertTrue(blocks.none{it.event.type=="turn.completed"})
    }

    @Test fun singleUnphasedAnswerIsNeverFoldedAway() {
        val blocks=nativeTimeline(seq(
            ChatEvent(type="user.message",threadId="t",eventId="u1",text="问"),
            ChatEvent(type="turn.started",threadId="t",eventId="s1",turnId="one"),
            ChatEvent(type="message.delta",threadId="t",eventId="m0",turnId="one",itemId="one:reply:0",text="只有最终答复"),
            ChatEvent(type="turn.completed",threadId="t",eventId="e1",turnId="one",status="completed"),
        ),"t")
        assertEquals(listOf("user.message","message.delta"),blocks.map{it.event.type})
        assertTrue(blocks.last().copyable)
        assertEquals("只有最终答复",blocks.last().copyText)
    }
}
