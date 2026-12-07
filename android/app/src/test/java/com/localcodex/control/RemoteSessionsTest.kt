package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

class RemoteSessionsTest {
    @Test fun cloudSnapshotIdentityCannotBeConfusedWithAnOrdinaryCodexId(){
        val cloud="cloud-snapshot:01a0f135-2353-7567-bd3f-f0a6780f2008"
        assertTrue(nativeReadOnlyThreadId(cloud))
        assertFalse(nativeReadOnlyThreadId(cloud.substringAfter(':')))
        assertEquals("codex",nativeThreadAgent(cloud))
        assertEquals("未知",nativeSnapshotStatus("unexpected"))
    }
    @Test fun taskDefaultsNeverInventAReasoningLevelForAnUnknownModel(){
        // Model capabilities are no longer hard-coded per model id: the picker
        // supplies the effort, and an unknown id must keep whatever the caller
        // already selected instead of being silently rewritten.
        assertEquals("medium",nativeTaskDefaultEffort("gpt-6.1-sol","medium"))
        assertEquals("high",nativeTaskDefaultEffort("gpt-6-astra","high"))
        assertEquals("low",nativeTaskDefaultEffort("custom-model","low"))
        assertEquals("",nativeTaskDefaultEffort("anything",""))
    }
}
