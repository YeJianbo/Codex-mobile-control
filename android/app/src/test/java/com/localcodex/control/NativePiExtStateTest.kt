package com.localcodex.control

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Pi extension status/widget state arrives keyed and latest-wins, and the
// thread settings carry the authoritative snapshot for a cold open. These pin
// the parse contract (missing = old gateway, empty = cleared) and that ext
// events never pose as tool activity.
class NativePiExtStateTest {
    @Test fun extSnapshotParsesStatusesWidgetsAndPlacement() {
        val snapshot = JSONObject("""{"extUi":{"statuses":{"进度":"正在检查…"},"widgets":{"git":{"lines":["main","+3 −1"],"placement":"belowComposer"}}}}""")
        val extUi = snapshot.parseExtUi()!!
        assertEquals(mapOf("进度" to "正在检查…"), extUi.statuses)
        assertEquals(listOf("main", "+3 −1"), extUi.widgets.getValue("git").lines)
        assertEquals("belowComposer", extUi.widgets.getValue("git").placement)
    }

    @Test fun widgetPlacementDefaultsAboveComposerAndEmptyMeansCleared() {
        val cleared = JSONObject("""{"extUi":{"statuses":{},"widgets":{}}}""").parseExtUi()!!
        assertTrue(cleared.statuses.isEmpty())
        assertTrue(cleared.widgets.isEmpty())
        val defaults = JSONObject("""{"extUi":{"widgets":{"w":{"lines":["a"]}}}}""").parseExtUi()!!
        assertEquals("aboveComposer", defaults.widgets.getValue("w").placement)
        // An older gateway never sends the field at all.
        assertNull(JSONObject("""{"model":"pi::ecnu/ecnu-max"}""").parseExtUi())
    }

    @Test fun extEventsNeverPoseAsToolActivity() {
        val events = listOf(
            ChatEvent("ext.status", "pi-1", extKey = "进度", extText = "正在检查…"),
            ChatEvent("ext.widget", "pi-1", extKey = "git", extLines = listOf("main"), extPlacement = "belowComposer"),
            ChatEvent("ext.editor", "pi-1", extKey = "", extText = "预填"),
            ChatEvent("tool.started", "pi-1", itemId = "t1", title = "运行命令"),
        )
        val items = nativeActivityItems(events)
        assertEquals(1, items.size)
        assertEquals("tool.started", items[0].type)
    }

    @Test fun extTextStaysNullWhenTheFieldIsAbsent() {
        // A clear (no text field) must not turn into an empty-string set, and
        // ordinary events must not leak their own text/key fields into ext state.
        val clear = JSONObject("""{"type":"ext.status","threadId":"pi-1","key":"进度"}""").toChatEvent()
        assertNull(clear.extText)
        assertEquals("进度", clear.extKey)
        val set = JSONObject("""{"type":"ext.status","threadId":"pi-1","key":"进度","text":""}""").toChatEvent()
        assertEquals("", set.extText)
        val ordinary = JSONObject("""{"type":"message.delta","threadId":"pi-1","text":"正文"}""").toChatEvent()
        assertNull(ordinary.extText)
        assertEquals("", ordinary.extKey)
    }
}
