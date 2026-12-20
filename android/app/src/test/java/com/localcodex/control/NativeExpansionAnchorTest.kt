package com.localcodex.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeExpansionAnchorTest {
    @Test fun visibleAnchorsKeepOnlyConversationRows(){
        val visible=listOf("older" to 0,"row-a" to 48,"activity" to 900,"row-b" to 220)
        assertEquals(listOf("row-a" to 48,"row-b" to 220),nativeVisibleAnchorItems(visible,setOf("row-a","row-b")))
    }

    @Test fun targetUsesFirstSurvivingAnchorWithHeaderAndNegatedOffset(){
        val anchors=listOf("gone" to -10,"row-b" to 120)
        assertEquals(2 to -120,nativeExpansionAnchorTarget(anchors,listOf("row-a","row-b","row-c"),1))
        assertEquals(0 to -120,nativeExpansionAnchorTarget(anchors,listOf("row-b"),0))
    }

    @Test fun targetIsNullWhenNoAnchorSurvivesOrRowsAreEmpty(){
        assertNull(nativeExpansionAnchorTarget(listOf("gone" to 5),listOf("row-a"),0))
        assertNull(nativeExpansionAnchorTarget(listOf("row-a" to 5),emptyList(),0))
        assertNull(nativeExpansionAnchorTarget(emptyList(),listOf("row-a"),0))
    }

    @Test fun driftDetectsInsertionAboveAndOffsetShiftButNotStableLayout(){
        val anchors=listOf("row-a" to -30,"row-b" to 140)
        assertFalse(nativeExpansionAnchorDrifted(anchors,listOf("row-a","row-b"),"row-a",-30))
        assertFalse(nativeExpansionAnchorDrifted(anchors,listOf("row-a","row-b"),"row-a",-31))
        // Rows inserted above the anchor row: the first visible row is new.
        assertTrue(nativeExpansionAnchorDrifted(anchors,listOf("new-row","row-a","row-b"),"new-row",-30))
        // Same row, but its on-screen offset moved beyond the tolerance.
        assertTrue(nativeExpansionAnchorDrifted(anchors,listOf("row-a","row-b"),"row-a",40))
        // Anchor row removed: falls back to the next surviving anchor.
        assertTrue(nativeExpansionAnchorDrifted(anchors,listOf("row-b","row-c"),"row-c",140))
        assertFalse(nativeExpansionAnchorDrifted(anchors,listOf("other"),null,0))
    }

    @Test fun restoreRunsOnlyWhileReadingStillAndNotPagingOrFollowing(){
        fun should(follow:Boolean=false,scroll:Boolean=false,returning:Boolean=false,restore:Boolean=false,loading:Boolean=false,tail:Boolean=false,older:Boolean=false) =
            nativeShouldRestoreExpansionAnchor(follow,scroll,returning,restore,loading,tail,older)
        assertTrue(should())
        assertFalse(should(follow=true))
        assertFalse(should(scroll=true))
        assertFalse(should(returning=true))
        assertFalse(should(restore=true))
        assertFalse(should(loading=true))
        assertFalse(should(tail=true))
        assertFalse(should(older=true))
    }

    @Test fun tailTeleportIsFirstPlacementOnly(){
        // First placement with the tail off-screen and not near it: jump once.
        assertTrue(nativeTailTeleportAllowed(placed=false,nearTail=false,tailVisible=false))
        // Streaming arrivals after placement must never teleport again.
        assertFalse(nativeTailTeleportAllowed(placed=true,nearTail=false,tailVisible=false))
        // Near the tail the smooth branch owns the scroll.
        assertFalse(nativeTailTeleportAllowed(placed=false,nearTail=true,tailVisible=false))
        // With the tail spacer visible the measured distance drives the scroll.
        assertFalse(nativeTailTeleportAllowed(placed=false,nearTail=false,tailVisible=true))
    }

    private fun entry(text:String)=NativeActivityItem(
        "item","title","tool.completed","",emptyList(),listOf("event"),false,
        listOf(ChatEvent(type="tool.completed",eventId="event",text=text)),
    )

    @Test fun preparedCacheReusesTheSameEntryAndSeparatesHydratedReplacements(){
        val cache=NativePreparedDetailCache(4)
        val entry=entry("body")
        var produced=0
        val first=cache.prepare(nativePreparedDetailKey("t",entry)){produced++;prepareNativeActivityDetail(entry)}
        val second=cache.prepare(nativePreparedDetailKey("t",entry)){produced++;prepareNativeActivityDetail(entry)}
        assertSame(first,second);assertEquals(1,produced)
        assertSame(first,cache.get(nativePreparedDetailKey("t",entry)))
        // A hydrated replacement carries different source events, so the
        // placeholder body must not be served for it.
        val hydrated=entry(text="full body")
        assertNull(cache.get(nativePreparedDetailKey("t",hydrated)))
        assertNull(cache.get(nativePreparedDetailKey("other-thread",entry)))
    }

    @Test fun preparedCacheStaysBounded(){
        val cache=NativePreparedDetailCache(2)
        listOf("a","b","c").forEach{text->
            val e=entry(text)
            cache.put(nativePreparedDetailKey("t",e),prepareNativeActivityDetail(e))
        }
        val surviving=listOf("a","b","c").count{text->cache.get(nativePreparedDetailKey("t",entry(text)))!=null}
        assertTrue(surviving<=2)
    }
}
