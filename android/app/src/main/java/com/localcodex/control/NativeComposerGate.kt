package com.localcodex.control

internal enum class NativeComposerGate {
    READY, STOP, CONNECTION, SENDING, UPLOADING, STOPPING, EMPTY, MODEL;
    val enabled get()=this==READY||this==STOP
}

/** What the send button does with the current draft. */
internal enum class NativeComposerDelivery {
    SEND, QUEUE;

    /** Button caption; the capability wording matches what actually happens. */
    val label get()=when(this){
        SEND->"发送消息"
        QUEUE->"加入队列"
    }
}

/**
 * 运行中发消息一律先加入队列；引导是队列行上的显式动作（改为引导）。
 */
internal fun nativeComposerDelivery(running:Boolean):NativeComposerDelivery=
    if(running)NativeComposerDelivery.QUEUE else NativeComposerDelivery.SEND

/** The button and diagnostics share the same decision, without recording draft text. */
internal inline fun nativeComposerGate(
    connected:Boolean,sending:Boolean,uploading:Boolean,stopping:Boolean,
    hasInput:Boolean,stop:Boolean,modelAvailable:()->Boolean,
):NativeComposerGate=when{
    !connected->NativeComposerGate.CONNECTION
    stopping->NativeComposerGate.STOPPING
    stop->NativeComposerGate.STOP
    sending->NativeComposerGate.SENDING
    uploading->NativeComposerGate.UPLOADING
    !hasInput->NativeComposerGate.EMPTY
    !modelAvailable()->NativeComposerGate.MODEL
    else->NativeComposerGate.READY
}
