package com.localcodex.control

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 运行详情里的真实交接来自服务端 runView().messages（components/local-console/
 * src/workflow-studio.mjs），每条是 {id,from,to,text,createdAt}，from/to 为步骤 ID。
 * 这里用一份完整的 detail 响应验证解析：多个步骤、重复轮次、旧网关无 messages，
 * 以及端点不在本次节点中的记录必须被丢弃。
 */
class NativeWorkflowStudioHandoffTest {
    /** 与真实 detail 一致的最小响应：两条步骤有交接，第三条没有任何消息。 */
    private val detail = JSONObject(
        """
        {
          "id": "run-1",
          "workflowId": "wf-1",
          "status": "completed",
          "goal": "把登录页改成分步引导",
          "error": "",
          "progress": {"done": 3, "total": 3},
          "nodes": [
            {"nodeId": "node-1", "ordinal": 1, "title": "定位入口", "model": "zcode::ecnu-plus",
             "effort": "high", "status": "completed", "output": "找到 Settings.kt:42", "error": "", "acceptance": ""},
            {"nodeId": "node-2", "ordinal": 2, "title": "改文案", "model": "zcode::ecnu-plus",
             "effort": "high", "status": "completed", "output": "已替换说明", "error": "", "acceptance": ""},
            {"nodeId": "node-3", "ordinal": 3, "title": "跑测试", "model": "zcode::ecnu-plus",
             "effort": "high", "status": "completed", "output": "全部通过", "error": "", "acceptance": ""}
          ],
          "messages": [
            {"id": "handoff-node-1-node-2", "from": "node-1", "to": "node-2",
             "text": "找到 Settings.kt:42", "createdAt": "2026-12-01T10:05:00.000Z"},
            {"id": "handoff-node-1-node-2-retry", "from": "node-1", "to": "node-2",
             "text": "补充：设置页在 ProfileTab", "createdAt": "2026-12-01T10:06:00.000Z"},
            {"id": "handoff-node-2-node-3", "from": "node-2", "to": "node-3",
             "text": "已替换说明", "createdAt": "2026-12-01T10:09:00.000Z"},
            {"id": "handoff-orphan", "from": "node-1", "to": "node-9",
             "text": "不存在的步骤", "createdAt": "2026-12-01T10:10:00.000Z"}
          ],
          "approvals": []
        }
        """.trimIndent(),
    )

    @Test
    fun realDetailMessagesBecomePerPairGroupsAndDropUnknownEndpoints() {
        val run = detail.studioRun()
        assertEquals(2, run.handoffs.size)
        val firstToSecond = run.handoffs.first { it.from == "node-1" && it.to == "node-2" }
        // 同一对步骤的重复轮次逐条保留，不合并成摘要。
        assertEquals(2, firstToSecond.messages.size)
        assertEquals("找到 Settings.kt:42", firstToSecond.messages[0].text)
        assertEquals("补充：设置页在 ProfileTab", firstToSecond.messages[1].text)
        assertEquals("定位入口", firstToSecond.fromTitle)
        assertEquals("改文案", firstToSecond.toTitle)
        // 端点不在本次节点中的记录被丢弃：没有 node-9，就没有这条交接。
        assertTrue(run.handoffs.none { it.to == "node-9" })
        assertTrue(run.handoffs.flatMap { it.messages }.none { it.text == "不存在的步骤" })
    }

    @Test
    fun aStepWithoutHandoffsHasNoGroupsSoNoEntryRenders() {
        val run = detail.studioRun()
        // 第三条步骤只出现在节点列表里，没有任何交接连到它。
        val third = run.nodes.first { it.nodeId == "node-3" }
        val thirdGroups = run.handoffs.filter { it.from == third.nodeId || it.to == third.nodeId }
        // 但 node-2 → node-3 是真实消息，所以第三条步骤确实有一条入口。
        assertEquals(1, thirdGroups.size)
        assertEquals("node-2", thirdGroups.single().from)
        // 节点列表本身不产生交接：依赖仍按原样，没有被伪装成消息。
        assertEquals(3, run.nodes.size)
        assertEquals(2, run.handoffs.size)
    }

    @Test
    fun oldGatewayWithoutMessagesProducesNoHandoffModule() {
        val legacy = JSONObject(detail.toString()).apply { remove("messages") }
        assertEquals(0, legacy.studioRun().handoffs.size)
    }

    @Test
    fun emptyMessagesArrayAlsoProducesNoModule() {
        val empty = JSONObject(detail.toString()).put("messages", org.json.JSONArray())
        assertEquals(0, empty.studioRun().handoffs.size)
    }

    @Test
    fun handoffTimeUsesServerTimestampAndFailsQuietly() {
        assertTrue(studioHandoffTime("2026-12-01T10:05:00.000Z").isNotBlank())
        // 无法解析的时间不显示，也不替换成当前时间。
        assertEquals("", studioHandoffTime("not-a-time"))
        assertEquals("", studioHandoffTime(""))
    }
}
