package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/** 运行中发消息一律先入队；引导是队列行上的显式动作（改为引导）。 */
class NativeComposerDeliveryTest {
    @Test fun idleTurnSends(){
        assertEquals(NativeComposerDelivery.SEND,nativeComposerDelivery(running=false))
    }

    @Test fun runningTurnAlwaysQueues(){
        assertEquals(NativeComposerDelivery.QUEUE,nativeComposerDelivery(running=true))
    }

    @Test fun labelsNameTheRealAction(){
        assertEquals("发送消息",NativeComposerDelivery.SEND.label)
        assertEquals("加入队列",NativeComposerDelivery.QUEUE.label)
    }
}
