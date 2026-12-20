package com.localcodex.control

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.channels.Channels
import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.thread
import kotlin.concurrent.withLock

/** Bridges the upstream VNC engine to the authenticated gateway WebSocket. */
internal class NativeVncTunnel(private val connect:(WebSocketListener)->WebSocket):AutoCloseable{
    constructor(gateway:GatewayClient,session:String):this({gateway.desktopWebSocket(session,it)})
    private val closed=AtomicBoolean(false)
    private val started=AtomicBoolean(false)
    private val resources=Any()
    private val listener=ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))
    private val accepted=CountDownLatch(1)
    private val opened=CompletableDeferred<Unit>()
    @Volatile private var local:Socket?=null
    @Volatile private var remote:WebSocket?=null
    // OkHttp's callback thread must never block: blocking it stalls Ping/Pong
    // control frames and makes the gateway drop a healthy session under load.
    // Encoded RFB bytes cannot be dropped mid-stream either, so a separate writer
    // thread drains a bounded FIFO queue; only an unrecoverable overflow closes
    // the tunnel cleanly instead of corrupting the VNC stream.
    private val downlinkLock=ReentrantLock()
    private val downlinkReady=downlinkLock.newCondition()
    private val downlink=ArrayDeque<ByteString>()
    private var downlinkBytes=0
    // nanoTime of the most recent inbound WebSocket message, whatever the queue
    // state: the liveness monitor treats this as proof the path is alive even
    // while decoding lags behind it.
    @Volatile var lastDownlinkNanos:Long=System.nanoTime()
    @Volatile private var writer:Thread?=null
    val address:String get()="127.0.0.1:${listener.localPort}"

    private fun attach(socket:Socket):Boolean=synchronized(resources){
        if(closed.get()){runCatching{socket.close()};false}else{local=socket;true}
    }
    private fun attach(socket:WebSocket):Boolean=synchronized(resources){
        if(closed.get()){socket.cancel();false}else{remote=socket;true}
    }
    private fun enqueue(bytes:ByteString){
        if(closed.get())return
        lastDownlinkNanos=System.nanoTime()
        val accounted=bytes.size.coerceAtMost(MAX_DOWNLINK_BYTES)
        val overflow=downlinkLock.withLock{
            if(closed.get())return
            if(downlink.isNotEmpty()&&(downlinkBytes+accounted>MAX_DOWNLINK_BYTES||downlink.size>=MAX_DOWNLINK_MESSAGES)){
                true
            }else{
                downlink.addLast(bytes);downlinkBytes+=accounted
                downlinkReady.signalAll()
                false
            }
        }
        if(overflow)close()
    }

    suspend fun open(){
      check(started.compareAndSet(false,true)){"桌面连接已经启动"}
      try{
        check(!closed.get()){"桌面连接已关闭"}
        thread(name="desktop-vnc-local",isDaemon=true){
            try{
                listener.soTimeout=15000
                val socket=listener.accept();socket.tcpNoDelay=true;if(!attach(socket))return@thread
                listener.close();accepted.countDown()
                val input=socket.getInputStream();val buffer=ByteArray(64*1024)
                while(!closed.get()){
                    val count=input.read(buffer);if(count<0)break
                    val ws=remote?:break
                    if(ws.queueSize()>MAX_UPLINK_BYTES||!ws.send(buffer.toByteString(0,count)))break
                }
            }catch(_:IOException){}finally{accepted.countDown();close()}
        }
        writer=thread(name="desktop-vnc-downlink",isDaemon=true){
            try{
                if(!accepted.await(15,TimeUnit.SECONDS))throw IOException("桌面连接超时")
                val socket=local?:throw IOException("桌面连接已关闭")
                // Wraps the socket's OutputStream so a ByteBuffer goes out without
                // the ByteString -> ByteArray copy the callback used to do.
                val output=Channels.newChannel(socket.getOutputStream())
                while(!closed.get()){
                    val bytes=downlinkLock.withLock{
                        while(!closed.get()&&downlink.isEmpty())downlinkReady.await(100,TimeUnit.MILLISECONDS)
                        if(closed.get())return@withLock null
                        downlink.removeFirst().also{downlinkBytes-=it.size.coerceAtMost(MAX_DOWNLINK_BYTES)}
                    }?:break
                    val buffer=bytes.asByteBuffer()
                    while(buffer.hasRemaining())output.write(buffer)
                }
            }catch(_:Exception){}finally{close()}
        }
        val upstream=connect(object:WebSocketListener(){
            override fun onOpen(webSocket:WebSocket,response:Response){if(attach(webSocket))opened.complete(Unit)}
            override fun onMessage(webSocket:WebSocket,bytes:ByteString){enqueue(bytes)}
            override fun onFailure(webSocket:WebSocket,t:Throwable,response:Response?){opened.completeExceptionally(IOException("远程桌面连接失败",t));close()}
            override fun onClosing(webSocket:WebSocket,code:Int,reason:String){close()}
            override fun onClosed(webSocket:WebSocket,code:Int,reason:String){opened.completeExceptionally(IOException("远程桌面连接已关闭"));close()}
        })
        attach(upstream)
        withTimeoutOrNull(15000){opened.await()} ?: throw IOException("远程桌面连接超时")
      }catch(e:Exception){close();throw e}
    }
    override fun close(){
        val owned=synchronized(resources){
            if(!closed.compareAndSet(false,true))return
            (local to remote).also{local=null;remote=null}
        }
        opened.completeExceptionally(IOException("远程桌面连接已关闭"))
        accepted.countDown()
        downlinkLock.withLock{downlink.clear();downlinkBytes=0;downlinkReady.signalAll()}
        writer?.interrupt()
        runCatching{owned.first?.close()};runCatching{listener.close()};owned.second?.cancel()
    }

    private companion object{
        // Bounded in both messages and bytes: absorb short decode spikes without
        // blocking OkHttp's callback thread or letting memory grow without bound.
        const val MAX_DOWNLINK_MESSAGES=1024
        const val MAX_DOWNLINK_BYTES=4*1024*1024
        const val MAX_UPLINK_BYTES=4L*1024*1024
    }
}
