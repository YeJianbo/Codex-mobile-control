package com.localcodex.control

import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.takeWhile

// The gateway keeps the most recent 1000 events in its replay ring; a
// resume can therefore replay up to that many frames at once, plus live
// frames arriving while the replay drains. The resume queue holds the
// whole ring plus the normal live headroom, and stays bounded.
internal const val SOCKET_EVENT_BUFFER_CAPACITY=256
internal const val RESUME_SOCKET_EVENT_BUFFER_CAPACITY=1256

internal fun <T> socketEvents(discardPendingOnClose:Boolean=false,onBufferOverflow:()->Unit={},onConsumerFailure:(Throwable)->Unit={},onDelivered:(T)->Unit={},bufferCapacity:Int=SOCKET_EVENT_BUFFER_CAPACITY,connect: ((T) -> Boolean, (Throwable?) -> Unit) -> (() -> Unit)): Flow<T> = flow {
    val failure=AtomicReference<Throwable?>()
    val finished=AtomicBoolean()
    callbackFlow<T> {
    fun fail(error:Throwable){failure.compareAndSet(null,error);finished.set(true);close(error)}
    val disconnect = connect({ event ->
        val sent = trySend(event)
        // Socket callbacks also read pongs. Never block that reader on the UI.
        // Overflow ends this connection so the existing reconnect path reloads
        // history and submission receipts instead of silently dropping events.
        if (sent.isFailure && !isClosedForSend) {onBufferOverflow();fail(IOException("实时连接需要重新同步"))}
        sent.isSuccess
    }, { error -> if(error!=null)fail(error) else {finished.set(true);close()}; Unit })
    awaitClose { disconnect() }
// A fresh reconnect replays at most 100 events; a resume may replay the
// whole recent-event ring. bufferCapacity bounds either backlog.
    }.buffer(bufferCapacity).takeWhile {
        // Chat restores closed transports through history and receipts; its
        // stale queue must not hold the UI. Notification readers keep queued work.
        failure.get()?.let{throw it}
        !discardPendingOnClose||!finished.get()
    }.collect { event ->
        try{
            // Delivered means handed to the collector below, not merely
            // queued by trySend: frames still buffered here (or discarded
            // on close) must not advance any replay cursor yet.
            onDelivered(event)
            emit(event)
        }catch(error:Throwable){
            if(error !is kotlinx.coroutines.CancellationException)onConsumerFailure(error)
            throw error
        }
    }
}
