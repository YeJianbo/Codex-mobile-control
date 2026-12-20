package com.localcodex.control

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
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

    private fun openedResponse()=Response.Builder()
        .request(Request.Builder().url("ws://127.0.0.1/").build())
        .protocol(Protocol.HTTP_1_1).code(101).message("").build()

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

    @Test fun downlinkIsOrderedAndDoesNotBlockTheWebSocketCallback()=runBlocking {
        val socket=Socket()
        lateinit var listener:WebSocketListener
        val tunnel=NativeVncTunnel { l-> listener=l; l.onOpen(socket,openedResponse()); socket }
        try {
            tunnel.open()
            val first=ByteString.of(1,2,3)
            val second=ByteString.of(4,5,6,7)
            // No one is reading the local end yet: enqueueing must return instead of
            // parking okhttp's callback thread on the TCP write.
            val started=System.nanoTime()
            listener.onMessage(socket,first)
            listener.onMessage(socket,second)
            val elapsedMs=(System.nanoTime()-started)/1_000_000
            assertTrue("onMessage blocked for ${elapsedMs}ms",elapsedMs<1000)

            val local=java.net.Socket("127.0.0.1",tunnel.address.substringAfterLast(':').toInt())
            try {
                local.soTimeout=5000
                val input=local.getInputStream()
                val got=ByteArray(first.size+second.size)
                var at=0
                while(at<got.size){
                    val n=input.read(got,at,got.size-at)
                    if(n<0)break
                    at+=n
                }
                assertEquals(got.size,at)
                assertArrayEquals(first.toByteArray()+second.toByteArray(),got)
            } finally {local.close()}
        } finally {tunnel.close()}
    }

    @Test fun anOverfullDownlinkClosesTheTunnelInsteadOfGrowingWithoutBound()=runBlocking {
        val socket=Socket()
        lateinit var listener:WebSocketListener
        val tunnel=NativeVncTunnel { l-> listener=l; l.onOpen(socket,openedResponse()); socket }
        try {
            tunnel.open()
            // More than the byte bound, with nobody draining the queue.
            val chunk=ByteArray(1024*1024).toByteString()
            repeat(5){listener.onMessage(socket,chunk)}
            assertTrue("the tunnel closed over the byte bound",socket.cancelled.get())
        } finally {tunnel.close()}
    }
}
