package com.localcodex.control

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class NativeVncTunnelTest {
    private class Socket:WebSocket {
        val cancelled=AtomicBoolean(false)
        override fun request()=Request.Builder().url("ws://127.0.0.1/").build()
        override fun queueSize()=0L
        override fun send(text:String)=!cancelled.get()
        override fun send(bytes:ByteString)=!cancelled.get()
        override fun close(code:Int,reason:String?)=true
        override fun cancel(){cancelled.set(true)}
    }

    @Test fun closingWhileWebSocketIsBeingCreatedCancelsLateSocket()=runBlocking {
        val entered=CountDownLatch(1);val release=CountDownLatch(1);val socket=Socket()
        val tunnel=NativeVncTunnel { entered.countDown();check(release.await(5,TimeUnit.SECONDS));socket }
        val result=async(Dispatchers.Default){runCatching{tunnel.open()}}
        try {
            assertTrue(entered.await(5,TimeUnit.SECONDS))
            tunnel.close()
        } finally {release.countDown()}
        assertTrue(result.await().isFailure)
        assertTrue(socket.cancelled.get())
        tunnel.close()
    }

    @Test fun upstreamClosingReleasesTunnelBeforeFactoryReturns()=runBlocking {
        val socket=Socket()
        val tunnel=NativeVncTunnel { listener->listener.onClosing(socket,1000,"");socket }
        assertTrue(runCatching{tunnel.open()}.isFailure)
        assertTrue(socket.cancelled.get())
        tunnel.close()
    }
}
