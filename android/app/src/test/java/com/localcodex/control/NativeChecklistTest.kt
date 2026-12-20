package com.localcodex.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The checklist is a per-turn card in the transcript. These fixtures cover the
 * acceptance cases: an old turn with a plan followed by a new turn without one,
 * several updates inside one turn, a replayed older snapshot after a reconnect,
 * an explicit clear, and a damaged payload that must not wipe the last list.
 */
class NativeChecklistTest {
    private fun at(seconds: Int) = "2026-12-03T10:00:0$seconds.000Z"

    private fun plan(eventId: String, turnId: String, createdAt: String, todos: String, toolName: String = "TodoWrite") =
        ChatEvent(
            type = "tool.started",
            threadId = "t",
            eventId = eventId,
            turnId = turnId,
            itemId = eventId,
            createdAt = createdAt,
            toolName = toolName,
            detail = """{"todos":$todos}""",
        )

    private fun user(eventId: String, createdAt: String, turnId: String = "") =
        ChatEvent(type = "user.message", threadId = "t", eventId = eventId, itemId = eventId, createdAt = createdAt, turnId = turnId, text = "做这件事")

    private fun steps(vararg pairs: Pair<String, String>) = pairs.joinToString(",") { (title, status) ->
        """{"content":"$title","status":"$status"}"""
    }

    private fun todoOf(stepList: List<ProcessStep>) = stepList.map { it.title to it.status }

    @Test fun anOldTurnKeepsItsCardAndANewTurnWithoutAPlanShowsNone() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("读取配置" to "completed", "改写实现" to "in_progress")}]"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "end1", createdAt = at(3), status = "completed"),
            user("u2", at(4)),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        val oldScope = snapshots.keys.first()
        assertEquals(listOf("读取配置", "改写实现"), snapshots[oldScope]!!.steps.map { it.title })
        // Exactly one scope has a plan: the new turn has none, so it must not
        // inherit the previous turn's list.
        assertEquals(1, snapshots.size)
        val anchors = nativeChecklistAnchors(events, "t")
        assertEquals(setOf(oldScope), anchors.keys)
    }

    @Test fun updatesInsideOneTurnReplaceTheSameSnapshot() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("第一步" to "pending", "第二步" to "pending")}]"),
            plan("p2", "", at(3), "[${steps("第一步" to "completed", "第二步" to "in_progress")}]"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(1, snapshots.size)
        assertEquals(listOf("第一步" to "completed", "第二步" to "in_progress"), todoOf(snapshots.values.first().steps))
        // One card per turn, anchored at the first plan event.
        val anchors = nativeChecklistAnchors(events, "t")
        assertEquals(listOf("p1"), anchors.values.toList())
    }

    @Test fun aReplayedOlderSnapshotDoesNotRollANewerListBack() {
        val events = listOf(
            user("u1", at(1)),
            plan("new", "", at(9), "[${steps("已完成" to "completed")}]"),
            // Reconnect replays the earlier update after the newer one.
            plan("old", "", at(2), "[${steps("已完成" to "pending")}]"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(listOf("已完成" to "completed"), todoOf(snapshots.values.first().steps))
    }

    @Test fun aReconnectRepeatingTheSameSnapshotStaysIdentical() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("一" to "completed")}]"),
            plan("p1", "", at(2), "[${steps("一" to "completed")}]"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(1, snapshots.size)
        assertEquals(listOf("一" to "completed"), todoOf(snapshots.values.first().steps))
    }

    @Test fun anExplicitEmptySnapshotClearsTheTurn() {
        val cleared = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("一" to "in_progress")}]"),
            plan("p2", "", at(3), "[]"),
        )
        val snapshot = nativeChecklistSnapshots(cleared, "t").values.first()
        assertTrue("an empty todos array is a real clear", snapshot.cleared)
        assertTrue(snapshot.steps.isEmpty())
    }

    @Test fun aDamagedPayloadKeepsTheLastGoodList() {
        val events = listOf(
            user("u1", at(1)),
            plan("good", "", at(2), "[${steps("一" to "in_progress", "二" to "pending")}]"),
            ChatEvent(type = "plan.updated", threadId = "t", eventId = "broken", createdAt = at(3), turnId = "", text = "not json at all"),
        )
        val snapshot = nativeChecklistSnapshots(events, "t").values.first()
        assertEquals(listOf("一", "二"), snapshot.steps.map { it.title })
    }

    @Test fun aSteerBelongsToTheRunningTurnAndDoesNotOpenANewScope() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("一" to "in_progress")}]"),
            ChatEvent(type = "user.message", threadId = "t", eventId = "steer", createdAt = at(3), steer = true, text = "再补充一点"),
            plan("p2", "", at(4), "[${steps("一" to "completed")}]"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(1, snapshots.size)
        assertEquals(listOf("一" to "completed"), todoOf(snapshots.values.first().steps))
    }

    @Test fun aFailedOrSkippedStepKeepsItsOwnStatus() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("失败项" to "failed", "跳过项" to "skipped", "完成项" to "completed")}]"),
        )
        assertEquals(
            listOf("失败项" to "failed", "跳过项" to "skipped", "完成项" to "completed"),
            todoOf(nativeChecklistSnapshots(events, "t").values.first().steps),
        )
    }

    @Test fun otherThreadsNeverContributeToThisChecklist() {
        val events = listOf(
            user("u1", at(1)),
            ChatEvent(type = "tool.started", threadId = "other", eventId = "x", createdAt = at(2), toolName = "TodoWrite", detail = """{"todos":[${steps("别的会话" to "pending")}]}"""),
        )
        assertTrue(nativeChecklistSnapshots(events, "t").isEmpty())
    }

    @Test fun theCardIsAttachedAtTheTurnsFirstPlanBlockOnly() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "", at(2), "[${steps("一" to "in_progress")}]"),
            plan("p2", "", at(3), "[${steps("一" to "completed")}]"),
        )
        val blocks = nativeTimeline(events, "t", running = true)
        assertEquals(1, blocks.count { it.checklist.isNotEmpty() })
        val card = blocks.first { it.checklist.isNotEmpty() }
        assertEquals(listOf("一" to "completed"), todoOf(card.checklist))
    }

    @Test fun thirtyStepsKeepEveryOneAndTheProgressCount() {
        val many = (1..30).joinToString(",") { """{"content":"步骤 $it","status":"${if (it <= 12) "completed" else "pending"}"}""" }
        val events = listOf(user("u1", at(1)), plan("p1", "", at(2), "[$many]"))
        val snapshot = nativeChecklistSnapshots(events, "t").values.first()
        assertEquals(30, snapshot.steps.size)
        assertEquals(12, snapshot.steps.count { it.status == "completed" })
    }

    @Test fun theCollapsedHeaderAndTheRowsComeFromOneSnapshot() {
        val steps=listOf(
            ProcessStep("读取配置","completed"),
            ProcessStep("改写实现","in_progress"),
            ProcessStep("运行检查","pending"),
            ProcessStep("旧步骤","failed"),
        )
        val header=nativeChecklistSummary(steps)
        assertEquals(1,header.done);assertEquals(4,header.total);assertEquals(1,header.failed)
        assertEquals("改写实现",header.current)
        assertEquals("清单 1/4 · 1 项失败 · 改写实现",header.label)
        // Every step keeps its own status, including the failed one.
        assertEquals(listOf("completed","in_progress","pending","failed"),steps.map{it.status})
    }

    @Test fun twoUpdatesOfTheSameTurnRefreshCountAndCurrentStepTogether() {
        val first=nativeChecklistSnapshots(listOf(
            user("u1",at(1)),
            plan("p1","",at(2),"[${steps("一" to "in_progress","二" to "pending","三" to "pending")}]"),
        ),"t").values.first()
        assertEquals("清单 0/3 · 一",nativeChecklistSummary(first.steps).label)
        val second=nativeChecklistSnapshots(listOf(
            user("u1",at(1)),
            plan("p1","",at(2),"[${steps("一" to "in_progress","二" to "pending","三" to "pending")}]"),
            plan("p2","",at(3),"[${steps("一" to "completed","二" to "in_progress","三" to "pending")}]"),
        ),"t").values.first()
        assertEquals("清单 1/3 · 二",nativeChecklistSummary(second.steps).label)
        assertEquals(listOf("completed","in_progress","pending"),second.steps.map{it.status})
    }

    @Test fun anEventCarryingATurnIdJoinsTheOpenTurnInsteadOfSplittingIt() {
        // Codex publishes plan.updated with a turn id while the prompt row has
        // none; both describe one turn and must share one card.
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "turn-1", at(2), "[${steps("一" to "in_progress")}]"),
            ChatEvent(type = "plan.updated", threadId = "t", eventId = "p2", createdAt = at(3), turnId = "turn-1", text = "{\"todos\":[${steps("一" to "completed")}]}"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(1, snapshots.size)
        assertEquals(listOf("一" to "completed"), todoOf(snapshots.values.first().steps))
        assertEquals(1, nativeChecklistAnchors(events, "t").size)
        assertEquals(1, nativeTimeline(events, "t", running = true).count { it.checklist.isNotEmpty() })
    }

    @Test fun twoTurnsWithTheirOwnPlansKeepTwoCards() {
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "t1", at(2), "[${steps("旧计划" to "completed")}]"),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "end1", createdAt = at(3), status = "completed", turnId = "t1"),
            user("u2", at(4)),
            plan("p2", "t2", at(5), "[${steps("新计划" to "pending")}]"),
        )
        val snapshots = nativeChecklistSnapshots(events, "t")
        assertEquals(2, snapshots.size)
        val scopes = nativeChecklistTurnScopes(events, "t")
        // Each turn's plan stays in its own scope: the old card keeps the old
        // list at its original position, the new turn gets its own card.
        assertEquals(scopes[1], scopes[2])
        assertEquals(scopes[4], scopes[3])
        val cards = nativeTimeline(events, "t", running = false).filter { it.checklist.isNotEmpty() }
        assertEquals(2, cards.size)
        assertEquals(listOf("旧计划"), cards[0].checklist.map { it.title })
        assertEquals(listOf("新计划"), cards[1].checklist.map { it.title })
    }

    @Test fun aFinishedTurnKeepsTheCardVisibleOutsideTheCollapsedProcessGroup() {
        // Once a turn ends it folds into one process group. The plan lives inside
        // that group, but the card must sit at the group's position in the
        // transcript and stay readable without expanding the group first.
        val events = listOf(
            user("u1", at(1)),
            plan("p1", "t1", at(2), "[${steps("一" to "completed", "二" to "completed")}]"),
            ChatEvent(type = "message.delta", threadId = "t", eventId = "a1", createdAt = at(3), turnId = "t1", itemId = "i1", text = "完成", phase = "final_answer", textComplete = true),
            ChatEvent(type = "turn.completed", threadId = "t", eventId = "end1", createdAt = at(4), status = "completed", turnId = "t1"),
        )
        val blocks = nativeTimeline(events, "t", running = false)
        val card = blocks.firstOrNull { it.checklist.isNotEmpty() }
        assertTrue("the card must be attached to a top-level block", card != null)
        assertTrue("the block carrying it is a folded process group", card!!.children.isNotEmpty())
        assertEquals(listOf("一", "二"), card.checklist.map { it.title })
        // Exactly one card for the turn, even though the plan is inside the group.
        assertEquals(1, blocks.count { it.checklist.isNotEmpty() })
    }
}
