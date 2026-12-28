package com.localcodex.control

import android.graphics.Bitmap
import android.os.Build
import android.os.SystemClock
import android.app.Activity
import android.content.pm.ActivityInfo
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.utf16CodePoint
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import net.sp00nz.vncfree.Rfb
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit
import java.io.IOException
import kotlin.math.roundToInt
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.max

// Resize changes input mapping. Ordinary frames only invalidate the painter.
private class DesktopFrameHolder{
    var buffer:FrameBuffer?=null
    var width by mutableIntStateOf(0)
    var height by mutableIntStateOf(0)
}
// 一个可复用的帧缓冲。dirty 累计自上次写入该缓冲以来的所有脏矩形：两个缓冲交替
// 使用时，目标缓冲落后不止一帧，只拷当前帧的脏区会留下旧内容。
private class FrameBuffer(val bitmap:Bitmap,val generation:Long){
    val painter=BitmapPainter(bitmap.asImageBitmap())
    val dirty=mutableListOf<IntArray>()
    var needsFull=true
}
// 三缓冲 + 一帧退休延迟：网络线程只写池中空闲缓冲，UI 显示完的缓冲再等一帧才归还，
// 避免 RenderThread 还在上传纹理时同一 Bitmap 被覆盖。
private class FramePool{
    private val free=LinkedBlockingDeque<FrameBuffer>()
    private val buffers=ArrayList<FrameBuffer>()
    @Volatile var generation=0L
    fun reset(w:Int,h:Int){
        generation++
        free.clear();buffers.clear()
        repeat(3){val buffer=FrameBuffer(Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888),generation);buffers.add(buffer);free.offer(buffer)}
    }
    // Every buffer misses every frame it is not the target of, so the frame's
    // rectangles go into all of them: A(1) -> B(2) -> A(3) has to leave A showing
    // 1+2+3, not 1+3. The source pixels are always the latest full frame, so a
    // rectangle from an older frame can be replayed correctly from it.
    fun record(rects:IntArray){
        for(buffer in buffers){
            if(buffer.needsFull)continue
            for(i in rects.indices step 4)buffer.dirty.add(intArrayOf(rects[i],rects[i+1],rects[i+2],rects[i+3]))
            // Bounded: a buffer nobody displays for long enough falls back to one
            // full copy instead of growing a list forever.
            if(buffer.dirty.size>MAX_DIRTY){buffer.dirty.clear();buffer.needsFull=true}
        }
    }
    fun take(active:()->Boolean):FrameBuffer?{
        while(active()){
            val buffer=free.poll(50,TimeUnit.MILLISECONDS)?:continue
            if(buffer.generation==generation)return buffer
        }
        return null
    }
    fun offer(buffer:FrameBuffer){if(buffer.generation==generation)free.offer(buffer)}
    private companion object{const val MAX_DIRTY=256}
}
// 【P0-2】DesktopFrame 降级为 IO→UI 线程间的帧载体，不再是状态的一部分。
private data class DesktopFrame(val buffer:FrameBuffer,val width:Int,val height:Int)
// 【P0-2】状态只含稳定标量（String/Boolean），不再携带 Bitmap。
private data class DesktopScreenState(val error:String="",val scroll:Boolean=false,val notice:String="")

// 【P0-1·报告 P0-3/§4/§7-1】PointerBus：手势层只积攒"最新指针位置"（latest-wins，
// 等价 CONFLATED 通道的合并语义），由 ≤60Hz 的帧同步循环合并发出，move 不再每个
// 触摸样本（60–120Hz）各发一条消息；按下/抬起/滚轮 tick/点击等离散事件不合并、
// 即时入队，且会作废待发 move，保证离散事件与合并 move 的先后顺序（否则"抬起"
// 可能被迟到的旧 move 覆盖，服务器端按键卡住）。仅在 UI 线程访问，无需加锁。
private class PointerBus{
    var hasPending=false
    var pendingMask=0;var pendingX=0;var pendingY=0
    var lastMask=Int.MIN_VALUE;var lastX=Int.MIN_VALUE;var lastY=Int.MIN_VALUE // 最近一次成功入队的 (mask,x,y)，去重基准
    var droppedPointers=0L // move 通道满入队失败的次数（观测用）：待发槽位保留最新值重试，绝不触发断连
    // 有新的待发 move 时才唤醒合帧循环；空闲时该循环挂在 receive 上，不每帧轮询。
    val wake=Channel<Unit>(Channel.CONFLATED)
}

private class DesktopConnection {
    private val closed=AtomicBoolean(false)
    private var tunnel:NativeVncTunnel?=null
    private var handle=0L
    // 【P0-3】可丢弃事件（refresh 探测等）的丢弃计数；挂起的 submit 只在通道
    // 已关闭（连接正在断开）时才会计数。
    var droppedInput=0L
    val input=Channel<(Long)->Unit>(256)
    val awaitingFrameSince=AtomicLong(SystemClock.elapsedRealtime())
    // 【P0-3·报告 P0-1/§3.2-C/§7-1】通道满绝不 stop()：旧实现 trySend 失败即自杀式
    // 断开整条连接（拖动冻结→黑屏→重连的直接根因之一）。
    // 【本轮·输入可靠性】满时挂起而不是丢弃：按键 down/up、组合键、文本输入都是
    // 成对/多步动作，丢一步就会修饰键卡住或字符重复，不能按可丢弃处理。通道容量
    // 有界（256），挂起有上限，不会形成无界队列；调用方都在协程作用域内（合帧
    // 循环、手势块、键盘动作），连接关闭时 input.cancel() 会让挂起抛异常，不会
    // 永久卡住。pointer 移动仍走 trySend 快路径（可合并、满时保留最新值下一帧重试）；
    // 离散指针事件（按下/抬起/滚轮/点击）同样走 submit 挂起入队。两者都不因通道满断连。
    suspend fun submit(action:(Long)->Unit){
        awaitingFrameSince.compareAndSet(0L,SystemClock.elapsedRealtime())
        try{input.send(action)}catch(_:ClosedSendChannelException){droppedInput++}
    }
    // For work that may be dropped: never waits for queue space.
    fun trySubmit(action:(Long)->Unit):Boolean{
        val result=input.trySend(action)
        if(result.isFailure)droppedInput++
        return result.isSuccess
    }
    fun stop(){
        val owned=synchronized(this){
            if(!closed.compareAndSet(false,true))return
            handle to tunnel
        }
        input.cancel()
        // Closing the tunnel first unblocks a writer that may own the native lock.
        owned.second?.close()
        if(owned.first!=0L)runCatching{Rfb.close(owned.first)}
    }
    @Synchronized fun attachTunnel(value:NativeVncTunnel):Boolean {if(closed.get()){value.close();return false};tunnel=value;return true}
    @Synchronized fun attach(h:Long):Boolean {if(closed.get()){Rfb.close(h);return false};handle=h;return true}
    @Synchronized fun free(h:Long){if(handle==h)handle=0;Rfb.free(h)}
}

@Composable internal fun NativeRemoteDesktop(vm:NativeViewModel,back:()->Unit){
    var state by remember { mutableStateOf(DesktopScreenState()) }
    var attempt by remember { mutableIntStateOf(0) }
    val context=LocalContext.current
    val uiScope=rememberCoroutineScope()
    val desktopPrefs=remember{context.getSharedPreferences("remote_desktop",0)}
    var scale by remember{mutableIntStateOf(desktopPrefs.getInt("scale",75).takeIf{it in listOf(50,75,100)}?:75)}
    var touchpad by remember{mutableStateOf(desktopPrefs.getBoolean("touchpad",true))}
    val pageActive=LocalManagementPageActive.current
    val activity=context as? Activity
    val originalOrientation=rememberSaveable { activity?.requestedOrientation?:ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
    val window=activity?.window
    val originalStatusVisible=rememberSaveable { window?.decorView?.let{androidx.core.view.ViewCompat.getRootWindowInsets(it)}?.isVisible(WindowInsetsCompat.Type.statusBars())?:true }
    val originalNavigationVisible=rememberSaveable { window?.decorView?.let{androidx.core.view.ViewCompat.getRootWindowInsets(it)}?.isVisible(WindowInsetsCompat.Type.navigationBars())?:true }
    val originalBehavior=rememberSaveable { window?.let{WindowCompat.getInsetsController(it,it.decorView).systemBarsBehavior}?:WindowInsetsControllerCompat.BEHAVIOR_DEFAULT }
    val originalCutout=rememberSaveable { if(Build.VERSION.SDK_INT>=28)window?.attributes?.layoutInDisplayCutoutMode?:0 else 0 }
    DisposableEffect(activity,pageActive){
        val controller=window?.let{WindowCompat.getInsetsController(it,it.decorView)}
        if(pageActive&&activity!=null&&window!=null){
            if(Build.VERSION.SDK_INT>=28)window.attributes=window.attributes.apply{layoutInDisplayCutoutMode=WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES}
            controller?.systemBarsBehavior=WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller?.hide(WindowInsetsCompat.Type.systemBars())
            activity.requestedOrientation=ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
        onDispose{
            if(pageActive&&activity!=null&&window!=null){
                if(Build.VERSION.SDK_INT>=28)window.attributes=window.attributes.apply{layoutInDisplayCutoutMode=originalCutout}
                controller?.systemBarsBehavior=originalBehavior
                if(originalStatusVisible)controller?.show(WindowInsetsCompat.Type.statusBars())
                if(originalNavigationVisible)controller?.show(WindowInsetsCompat.Type.navigationBars())
                if(!activity.isChangingConfigurations)activity.requestedOrientation=originalOrientation
            }
        }
    }
    BackHandler(enabled=pageActive,onBack=back)
    val active=pageActive&&vm.uiForeground&&vm.state.connected
    var busyRetry by rememberSaveable{mutableIntStateOf(0)}
    var reconnectRetry by rememberSaveable{mutableIntStateOf(0)}
    val connection=remember(active,vm.state.activeAddress,attempt,scale){DesktopConnection()}
    // 会话创建单飞守卫放在 ViewModel，覆盖配置变化引起的重组合，避免并发占满网关 2 个槽位。
    val createGate=vm.desktopSessionGate
    // 【P0-2】帧位图稳定容器 + 稳定标量状态：新帧到达时只写容器并递增 frameSeq，
    // 不再重建含 Bitmap 的 state（详见 DesktopFrameHolder 注释）。
    val frameHolder=remember(connection){DesktopFrameHolder()}
    val frameSeq=remember(connection){mutableLongStateOf(0L)}
    val hasFrame=remember(connection){mutableStateOf(false)}
    val bus=remember{PointerBus()}
    // 帧缓冲与 IO→UI 的投递通道：生产者不再直接改 UI 持有的位图。
    val framePool=remember(connection){FramePool()}
    val frames=remember(connection){Channel<DesktopFrame>(1)}
    // 最多只有 3 个缓冲可能退休，所以这个 UNLIMITED 通道实际上是有界的。
    val retired=remember(connection){Channel<FrameBuffer>(Channel.UNLIMITED)}
    fun clearFrame(){
        frameHolder.buffer?.let{retired.trySend(it)}
        frameHolder.buffer=null;frameHolder.width=0;frameHolder.height=0;hasFrame.value=false;frameSeq.value=0L
    }
    // 【P0-1·P0-3】【输入可靠性】统一输入发送路径：pointer=离散事件（按下/抬起/滚轮/点击，
    // 不合并，走 suspend submit 有序可靠入队，通道满时挂起等待）；pointerMove=普通移动
    // （只覆盖待发槽位，≤60Hz 合帧走 trySend 快路径），语义见 PointerBus 注释。
    // 普通 move 与无按键移动都绝不因队列满断连；离散事件先作废待发 move 再入队，
    // 保证"先 move 后按下/抬起"的顺序不被合并打乱，抬起也一定排在原位置送达。
    fun enqueueMove(mask:Int,px:Int,py:Int):Boolean{
        if(mask==bus.lastMask&&px==bus.lastX&&py==bus.lastY)return true
        connection.awaitingFrameSince.compareAndSet(0L,SystemClock.elapsedRealtime())
        val ok=connection.input.trySend{h->Rfb.pointer(h,mask,px,py)}.isSuccess
        if(ok){bus.lastMask=mask;bus.lastX=px;bus.lastY=py}else bus.droppedPointers++
        return ok
    }
    fun pointer(mask:Int,x:Float,y:Float){
        val w=frameHolder.width;val h=frameHolder.height;if(w<=0||h<=0)return
        // 离散指针事件作废待发 move：保证"先 move 后按下/抬起"的顺序不被合并打乱
        bus.hasPending=false
        val px=(x*(w-1)).toInt();val py=(y*(h-1)).toInt()
        if(mask==bus.lastMask&&px==bus.lastX&&py==bus.lastY)return
        uiScope.launch(start=CoroutineStart.UNDISPATCHED){connection.submit{h->Rfb.pointer(h,mask,px,py)}}
        bus.lastMask=mask;bus.lastX=px;bus.lastY=py
    }
    fun pointerMove(mask:Int,x:Float,y:Float){
        val w=frameHolder.width;val h=frameHolder.height;if(w<=0||h<=0)return
        // 【P0-1】move 只覆盖最新值（等价 CONFLATED 合并语义），不逐条入队
        bus.hasPending=true;bus.pendingMask=mask;bus.pendingX=(x*(w-1)).toInt();bus.pendingY=(y*(h-1)).toInt()
        bus.wake.trySend(Unit)
    }
    // 输入动作一律 suspend：按键、组合键、文本输入都不再有“满则丢弃”路径。
    suspend fun key(code:Int){connection.submit{h->Rfb.key(h,code,true);Rfb.key(h,code,false)}}
    suspend fun chord(modifier:Int,code:Int){connection.submit{h->Rfb.key(h,modifier,true);try{Rfb.key(h,code,true);Rfb.key(h,code,false)}finally{Rfb.key(h,modifier,false)}}}
    suspend fun typeText(value:String){connection.submit{h->Rfb.typeText(h,value)}}
    // 外接键盘路径（onKeyEvent 回调里没有协程）经 UI 作用域按序入队；修饰键与
    // 组合键的按下/抬起配对由画布侧维护，这里只负责顺序执行同一条输入通道。
    fun keyDown(code:Int){uiScope.launch{try{connection.submit{h->Rfb.key(h,code,true)}}catch(_:CancellationException){}}}
    fun keyUp(code:Int){uiScope.launch{try{connection.submit{h->Rfb.key(h,code,false)}}catch(_:CancellationException){}}}
    fun tapKey(code:Int){uiScope.launch{try{key(code)}catch(_:CancellationException){}}}
    fun typeChar(value:String){uiScope.launch{try{typeText(value)}catch(_:CancellationException){}}}
    DisposableEffect(connection){onDispose{connection.stop();frames.close();retired.close()}}
    // UI 消费：只把已完成的帧换成显示引用，旧帧再等一帧才还给池，给 RenderThread
    // 留出上传纹理的时间。
    LaunchedEffect(connection,active){
        if(!active)return@LaunchedEffect
        try{
            for(frame in frames){
                if(frame.buffer.generation!=framePool.generation){framePool.offer(frame.buffer);continue}
                val previous=frameHolder.buffer
                frameHolder.buffer=frame.buffer;frameHolder.width=frame.width;frameHolder.height=frame.height
                if(!hasFrame.value){if(busyRetry!=0)busyRetry=0;if(reconnectRetry!=0)reconnectRetry=0}
                hasFrame.value=true;frameSeq.value++
                if(state.error.isNotEmpty())state=state.copy(error="")
                if(previous!=null)retired.trySend(previous)
            }
        }finally{
            while(true){val frame=frames.tryReceive().getOrNull()?:break;framePool.offer(frame.buffer)}
        }
    }
    LaunchedEffect(connection){
        for(buffer in retired){
            withFrameNanos{}
            framePool.offer(buffer)
            while(true){val next=retired.tryReceive().getOrNull()?:break;framePool.offer(next)}
        }
    }
    LaunchedEffect(connection,active){
        if(!active){clearFrame();return@LaunchedEffect}
        clearFrame();state=state.copy(error="",notice="")
        try{
            if(Build.SUPPORTED_ABIS.none{it=="arm64-v8a"||it=="x86_64"})throw IllegalStateException("当前设备架构暂不支持远程桌面")
            if(vm.state.publicUrl.isNotBlank()&&vm.state.activeAddress==vm.state.publicUrl)throw IllegalStateException("请先切换到内网连接")
            val info=createGate.withLock{
                ensureActive()
                vm.threadToolRequest("POST","/api/desktop/session?scale=$scale")
            }
            val sessionId=info.getString("id")
            val tunnel=NativeVncTunnel(vm.desktopGateway(),sessionId);if(!connection.attachTunnel(tunnel))return@LaunchedEffect;tunnel.open()
            // Keep acquisition and freeing in one dispatcher scope: cancellation
            // must not discard a native handle while returning to the UI thread.
            withContext(Dispatchers.IO){
            // JNI 握手是阻塞读，单独取消协程不能唤醒它；超时关本次隧道。
            val handshake=launch{delay(12000);tunnel.close()}
            val handle=try{Rfb.connect(tunnel.address,"",info.getString("password"),context.filesDir.path)}
                finally{handshake.cancel()}
            var sender:Job?=null;var monitor:Job?=null
            try{
                if(!connection.attach(handle))return@withContext
                ensureActive()
                val lastFrame=AtomicLong(SystemClock.elapsedRealtime())
                connection.awaitingFrameSince.set(lastFrame.get())
                sender=launch{try{for(action in connection.input)action(handle)}catch(e:Exception){connection.stop();throw e}}
                monitor=launch{
                    var probedFrame=-1L
                    var firstProbe=0L
                    var retried=false
                    // A slow status request must not delay refresh or frame timeout detection.
                    launch {
                        val endpoint="/api/desktop/session/status?id=${android.net.Uri.encode(sessionId)}"
                        delay(1000)
                        while(isActive){
                            val status=try{
                                withTimeoutOrNull(2000L){vm.desktopGateway().nativeJsonAsync("GET",endpoint)}
                            }catch(e:CancellationException){throw e}catch(_:Exception){null}
                            if(status!=null)withContext(Dispatchers.Main.immediate){
                                val notice=when{
                                    !status.optBoolean("inputBlocked")->""
                                    status.optString("administrator")=="unavailable"->"电脑端管理员输入不可用"
                                    else->"Windows 未接收输入"
                                }
                                if(state.notice!=notice)state=state.copy(notice=notice)
                            }
                            delay(3000)
                        }
                    }
                    while(isActive){
                        delay(1000)
                        val now=SystemClock.elapsedRealtime()
                        val decoded=lastFrame.get()
                        val waiting=connection.awaitingFrameSince.get()
                        // 静止桌面保留低频探测；首帧或交互后两秒无画面就请求整屏。
                        // 只有实际解出新帧才结束探测，零散入站字节只能延长宽限期。
                        if(probedFrame!=decoded){
                            if(now-decoded<30000L && (waiting==0L || now-waiting<2000L))continue
                            probedFrame=decoded
                            firstProbe=now
                            retried=false
                            connection.trySubmit{h->Rfb.refresh(h)}
                            continue
                        }
                        val elapsed=now-firstProbe
                        val inboundAge=TimeUnit.NANOSECONDS.toMillis(System.nanoTime()-tunnel.lastDownlinkNanos)
                        if(elapsed>=15000L || (elapsed>=8000L && inboundAge>=4000L)){
                            if(lastFrame.get()!=decoded)continue
                            connection.stop()
                            throw IOException("电脑桌面画面响应超时")
                        }
                        if(!retried && elapsed>=4000L && inboundAge>=2000L){
                            retried=true
                            connection.trySubmit{h->Rfb.refresh(h)}
                        }
                    }
                }
                var pixels=IntArray(0);var pixelW=0;var pixelH=0
                // An older libvncfree_jni.so has no dirty(): fall back to one full
                // rectangle instead of failing the session.
                var dirtySupported=true
                while(isActive){
                    val scopeContext=coroutineContext
                    val frame=withContext(Dispatchers.IO) downlink@{
                        val size=Rfb.waitFrame(handle);val w=size ushr 16;val h=size and 0xffff
                        connection.awaitingFrameSince.set(0L)
                        lastFrame.set(SystemClock.elapsedRealtime())
                        if(w<=0||h<=0||w.toLong()*h>32000000)throw IllegalStateException("桌面画面尺寸无效")
                        val fresh=w!=pixelW||h!=pixelH
                        if(fresh){pixelW=w;pixelH=h;pixels=IntArray(w*h);framePool.reset(w,h)}
                        Rfb.copy(handle,pixels,fresh)
                        val rects=if(fresh)intArrayOf(0,0,w,h) else if(dirtySupported){
                            try{Rfb.dirty(handle)}catch(_:UnsatisfiedLinkError){dirtySupported=false;intArrayOf(0,0,w,h)}
                        }else intArrayOf(0,0,w,h)
                        framePool.record(rects)
                        val buffer=framePool.take{scopeContext.isActive}?:return@downlink null
                        if(buffer.needsFull){
                            buffer.bitmap.setPixels(pixels,0,w,0,0,w,h)
                            buffer.needsFull=false
                        }else{
                            // 只把该缓冲自上次写入以来累计的脏矩形拷进 Bitmap，不再每帧全屏
                            // setPixels（那是小脏区也要 8MB memcpy 的直接浪费）。
                            for(r in buffer.dirty){
                                val (x,y,rw,rh)=r
                                if(rw>0&&rh>0)buffer.bitmap.setPixels(pixels,y*w+x,w,x,y,rw,rh)
                            }
                        }
                        buffer.dirty.clear()
                        DesktopFrame(buffer,w,h)
                    }?:break
                    // 投递到 UI；通道满时丢掉尚未显示的旧帧并回收它的缓冲。
                    var published=false
                    while(isActive){
                        if(frames.trySend(frame).isSuccess){published=true;break}
                        val stale=frames.tryReceive().getOrNull()
                        if(stale!=null)framePool.offer(stale.buffer)
                    }
                    if(!published)framePool.offer(frame.buffer)
                }
            }finally{connection.stop();withContext(NonCancellable){monitor?.cancelAndJoin();sender?.cancelAndJoin();connection.free(handle)}}
            }
        }catch(e:CancellationException){throw e}catch(e:LinkageError){clearFrame();state=state.copy(error="当前设备无法加载远程桌面组件")}
        catch(e:Exception){
            clearFrame();state=state.copy(error=e.message?:"远程桌面连接失败")
            // A just-expired session keeps its slot for seconds; wait it out instead of
            // making the user hammer retry while every attempt claims a new slot.
            if(e.message?.contains("正在使用")==true&&busyRetry<5){busyRetry++;state=state.copy(error="桌面服务忙，正在自动重试…");delay(8000);attempt++}
            else if(e is IOException&&reconnectRetry<3){reconnectRetry++;state=state.copy(error="画面连接已断开，正在重连…");delay(reconnectRetry*1500L);attempt++}
        }
        finally{connection.stop()}
    }
    // 【P0-1·报告 §4/§7-1】发送节流：跟随 vsync 合帧发送待发 move，16ms 门限固定
    // ~60Hz 上限（120Hz 高刷/触摸采样也不再逐样本发送）。离散事件不经此路径、保持即时。
    LaunchedEffect(connection,active){
        // 换连接（重连/改分辨率）时清空旧连接遗留的待发 move、唤醒信号与去重基准
        bus.hasPending=false;bus.lastMask=Int.MIN_VALUE;bus.lastX=Int.MIN_VALUE;bus.lastY=Int.MIN_VALUE
        while(bus.wake.tryReceive().isSuccess){}
        if(!active)return@LaunchedEffect
        var lastFlush=0L
        while(isActive){
            // 空闲时挂起，只有 pointerMove 投递了最新值才进入下一帧的合帧发送。
            bus.wake.receive()
            var frame=withFrameNanos{it}
            // 用帧时间而不是 SystemClock 做门限：同一帧内的多次触摸样本合并成一条，
            // 不在 vsync 回调之外再叠一套计时。
            if(frame-lastFlush<16_000_000L)frame=withFrameNanos{it}
            if(!bus.hasPending)continue
            lastFlush=frame
            // 入队失败（通道满）保留待发槽位，下一帧重试最新值；不影响连接存活
            if(enqueueMove(bus.pendingMask,bus.pendingX,bus.pendingY))bus.hasPending=false
        }
    }
    NativeRemoteDesktopContent(state,hasFrame.value,frameHolder,frameSeq,vm.state.connected,scale,{value->if(scale!=value){scale=value;desktopPrefs.edit().putInt("scale",value).apply()}},touchpad,{touchpad=!touchpad;desktopPrefs.edit().putBoolean("touchpad",touchpad).apply()},back,{busyRetry=0;reconnectRetry=0;attempt++},{state=state.copy(scroll=!state.scroll)},
        ::pointer,::pointerMove,::key,::chord,::keyDown,::keyUp,::tapKey,::typeChar,{value->
            if(value.isEmpty())false else try{typeText(value);true}catch(_:CancellationException){false}
        })
}

// 【P0-2】hasFrame/frameHolder/frameSeq 均为稳定参数：本函数不再随新帧重组，
// 帧序号只由画布的绘制阶段读取。
@Composable private fun NativeRemoteDesktopContent(state:DesktopScreenState,hasFrame:Boolean,frameHolder:DesktopFrameHolder,frameSeq:State<Long>,connected:Boolean,scale:Int,onScale:(Int)->Unit,touchpad:Boolean,toggleTouchpad:()->Unit,back:()->Unit,retry:()->Unit,toggleScroll:()->Unit,pointer:(Int,Float,Float)->Unit,movePointer:(Int,Float,Float)->Unit,key:suspend (Int)->Unit,chord:suspend (Int,Int)->Unit,keyDown:(Int)->Unit,keyUp:(Int)->Unit,tapKey:(Int)->Unit,onTypeText:(String)->Unit,onSendText:suspend (String)->Boolean){
    var keysOpen by remember{mutableStateOf(false)}
    var scaleOpen by remember{mutableStateOf(false)}
    var inputOpen by rememberSaveable{mutableStateOf(false)}
    var collapsed by rememberSaveable{mutableStateOf(false)}
    var toolbarX by rememberSaveable{mutableFloatStateOf(.5f)}
    var toolbarY by rememberSaveable{mutableFloatStateOf(.95f)}
    var toolbarSize by remember{mutableStateOf(IntSize.Zero)}
    val ready=connected&&hasFrame
    val keyScope=rememberCoroutineScope()
    fun closeInput(){inputOpen=false}
    BackHandler(enabled=inputOpen){closeInput()}
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black).testTag("remoteDesktop")){
        val spaceX=(constraints.maxWidth-toolbarSize.width).coerceAtLeast(0).toFloat()
        val spaceY=(constraints.maxHeight-toolbarSize.height).coerceAtLeast(0).toFloat()
        if(hasFrame)DesktopCanvas(frameHolder,frameSeq,inputOpen,state.scroll,touchpad,pointer,movePointer,keyDown,keyUp,tapKey,onTypeText,Modifier.fillMaxSize())
        else Column(Modifier.align(Alignment.Center),horizontalAlignment=Alignment.CenterHorizontally){
            Text(if(connected)state.error.ifBlank{"正在连接电脑桌面…"} else "连接电脑后使用",color=Color.White,fontSize=14.sp)
            if(connected&&state.error.isNotBlank())TextButton(onClick=retry){Text("重试")}
        }
        if(state.notice.isNotBlank())Box(Modifier.align(Alignment.TopCenter).padding(top=48.dp).padding(horizontal=16.dp).clip(RoundedCornerShape(12.dp)).background(Color(0xcc20242b)).padding(horizontal=12.dp,vertical=8.dp)){
            Text(state.notice,color=Color.White,fontSize=12.sp)
        }
        Row(Modifier.offset{IntOffset((spaceX*toolbarX).roundToInt(),(spaceY*toolbarY).roundToInt())}
            .onSizeChanged{toolbarSize=it}.clip(RoundedCornerShape(24.dp))
            .background(Color(0xff20242b).copy(alpha=.68f)).border(1.dp,Color.White.copy(alpha=.14f),RoundedCornerShape(24.dp))
            .padding(horizontal=2.dp).testTag("remoteDesktopToolbar"),verticalAlignment=Alignment.CenterVertically){
            Box(Modifier.size(width=28.dp,height=44.dp).pointerInput(spaceX,spaceY){
                detectDragGestures{change,drag->change.consume();toolbarX=(toolbarX+drag.x/max(1f,spaceX)).coerceIn(0f,1f);toolbarY=(toolbarY+drag.y/max(1f,spaceY)).coerceIn(0f,1f)}
            }.testTag("moveRemoteDesktopToolbar"),contentAlignment=Alignment.Center){Text("⠿",color=Color.White.copy(alpha=.65f),fontSize=20.sp)}
            DesktopToolbarButton(R.drawable.ic_lucide_arrow_left,"返回",true,back)
            if(!collapsed){
            TextButton(onClick=toggleTouchpad,contentPadding=PaddingValues(horizontal=8.dp)){Text(if(touchpad)"触摸板" else "触屏",color=Color.White,fontSize=13.sp)}
            TextButton(onClick=toggleScroll,enabled=ready,contentPadding=PaddingValues(horizontal=8.dp)){Text(if(state.scroll)"滚动" else "拖动",color=if(ready)Color.White else Color.Gray,fontSize=13.sp)}
            DesktopToolbarButton(R.drawable.ic_lucide_pencil,"输入文字",ready){inputOpen=true}
            RepeatKeyButton("退格",ready){key(0xff08)}
            DesktopToolbarButton(R.drawable.ic_lucide_rotate_cw,"重新连接",connected,retry)
            Box{
                TextButton(onClick={scaleOpen=true},contentPadding=PaddingValues(horizontal=8.dp)){Text("${scale}%",color=Color.White,fontSize=13.sp)}
                ModernDropdown(scaleOpen,{scaleOpen=false},180.dp){
                    listOf(50,75,100).forEach{value->PopupMenuRow(R.drawable.ic_lucide_monitor,if(value==100)"原始画质" else "${value}% 分辨率"){scaleOpen=false;onScale(value)}}
                }
            }
            Box{
                DesktopToolbarButton(R.drawable.ic_lucide_ellipsis,"快捷键",ready){keysOpen=true}
                ModernDropdown(keysOpen,{keysOpen=false},200.dp){
                    listOf("Esc" to 0xff1b,"Tab" to 0xff09,"删除" to 0xffff,"开始菜单" to 0xffeb).forEach{(label,code)->
                        PopupMenuRow(R.drawable.ic_lucide_terminal,label){keysOpen=false;keyScope.launch{key(code)}}
                    }
                    listOf("全选" to 'a'.code,"复制" to 'c'.code,"粘贴" to 'v'.code).forEach{(label,code)->
                        PopupMenuRow(R.drawable.ic_lucide_terminal,label){keysOpen=false;keyScope.launch{chord(0xffe3,code)}}
                    }
                    PopupMenuRow(R.drawable.ic_lucide_terminal,"切换窗口"){keysOpen=false;keyScope.launch{chord(0xffe9,0xff09)}}
                }
            }
            }
            DesktopToolbarButton(if(collapsed)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,if(collapsed)"展开工具栏" else "收起工具栏",true){collapsed=!collapsed}
        }
        if(inputOpen){
            Dialog(onDismissRequest=::closeInput,properties=DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)){
                val inputFocus=remember{FocusRequester()}
                val keyboard=LocalSoftwareKeyboardController.current
                val dialogScope=rememberCoroutineScope()
                // 输入框本地持有 TextFieldValue：中文 composition（组词）只存在于手机端，
                // 提交时只取已提交部分，组词中的剩余部分留在框里，不重复发送。
                var field by remember{mutableStateOf(TextFieldValue())}
                LaunchedEffect(ready){if(ready){withFrameNanos{};inputFocus.requestFocus();keyboard?.show()}}
                fun committedText():String{
                    val c=field.composition?:return field.text
                    return field.text.substring(0,c.start)+field.text.substring(c.end)
                }
                fun submit(){
                    if(!ready)return
                    val committed=committedText();if(committed.isEmpty())return
                    val c=field.composition
                    // 立即摘掉已提交文本（组词部分保留）：连点发送或 IME 连发-action 都不会重上行。
                    field=if(c==null)TextFieldValue() else TextFieldValue(field.text.substring(c.start,c.end),TextRange(c.end-c.start))
                    dialogScope.launch{
                        val ok=try{onSendText(committed)}catch(_:CancellationException){false}
                        if(!ok){
                            val keep=field.text;field=TextFieldValue(committed+keep,TextRange((committed+keep).length))
                        }else{
                            // 连续提交：发送完成后焦点和键盘拉回，直接打下一句。
                            inputFocus.requestFocus();keyboard?.show()
                        }
                    }
                }
                Box(Modifier.fillMaxSize().imePadding().navigationBarsPadding().padding(12.dp),contentAlignment=Alignment.BottomCenter){
                    Row(Modifier.widthIn(max=600.dp).fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(MaterialTheme.colors.surface)
                        .padding(start=8.dp,end=4.dp,bottom=4.dp).testTag("remoteDesktopInput"),verticalAlignment=Alignment.CenterVertically){
                        TextField(field,{field=it},Modifier.weight(1f).focusRequester(inputFocus).testTag("remoteDesktopText"),placeholder={Text("输入文字")},singleLine=true,enabled=ready,
                            keyboardOptions=KeyboardOptions(imeAction=ImeAction.Send),keyboardActions=KeyboardActions(onSend={submit()}))
                        IconButton(onClick={submit()},enabled=ready&&committedText().isNotEmpty()){ModernIcon(R.drawable.ic_lucide_arrow_up,"发送文字")}
                        IconButton(onClick={keyScope.launch{key(0xff0d)}},enabled=ready){ModernIcon(R.drawable.ic_lucide_arrow_right,"回车")}
                        IconButton(onClick=::closeInput,modifier=Modifier.testTag("closeRemoteDesktopInput")){ModernIcon(R.drawable.ic_lucide_x,"关闭输入")}
                    }
                }
            }
        }
    }
}

@Composable private fun DesktopToolbarButton(icon:Int,label:String,enabled:Boolean,onClick:()->Unit){
    IconButton(onClick=onClick,enabled=enabled,modifier=Modifier.size(42.dp)){
        Icon(painterResource(icon),contentDescription=label,modifier=Modifier.size(20.dp),tint=if(enabled)Color.White else Color.Gray)
    }
}

// 长按连发键（退格）：按下立即触发一次，停顿 380ms 后以 85ms 间隔重复，
// 直到抬手；手势被父级拦截取消时随取消停止，不再向已关闭的会话发键。
@Composable private fun RepeatKeyButton(text:String,enabled:Boolean,onTap:suspend ()->Unit){
    // pointerInput 是受限协程作用域，不能直接调外部 suspend lambda，经普通作用域发射。
    val repeatScope=rememberCoroutineScope()
    Box(Modifier.size(width=52.dp,height=44.dp).clip(RoundedCornerShape(8.dp))
        .pointerInput(enabled,onTap){
            if(!enabled)return@pointerInput
            awaitEachGesture{
                awaitFirstDown(requireUnconsumed=false).consume()
                repeatScope.launch{onTap()}
                var first=true
                while(true){
                    val event=withTimeoutOrNull(if(first)380 else 85){awaitPointerEvent()}
                    first=false
                    if(event==null)repeatScope.launch{onTap()}
                    else{event.changes.forEach{it.consume()};if(event.changes.none{it.pressed})break}
                }
            }
        },contentAlignment=Alignment.Center){
        Text(text,color=if(enabled)Color.White else Color.Gray,fontSize=13.sp)
    }
}

// 外接键盘组合键用的字母/数字键表：Ctrl+L 时 utf16CodePoint 是控制码（12）而不是
// 'l'，所以快捷键字母必须从 Key 本身取，不能从码点取。
private val shortcutLetterKeys=listOf(Key.A,Key.B,Key.C,Key.D,Key.E,Key.F,Key.G,Key.H,Key.I,Key.J,Key.K,Key.L,Key.M,Key.N,Key.O,Key.P,Key.Q,Key.R,Key.S,Key.T,Key.U,Key.V,Key.W,Key.X,Key.Y,Key.Z,Key.Zero,Key.One,Key.Two,Key.Three,Key.Four,Key.Five,Key.Six,Key.Seven,Key.Eight,Key.Nine)
private fun shortcutLetterCode(key:Key):Int?{
    val i=shortcutLetterKeys.indexOf(key);if(i<0)return null
    return if(i<26)'a'.code+i else '0'.code+(i-26)
}

@Composable private fun DesktopCanvas(frameHolder:DesktopFrameHolder,frameSeq:State<Long>,inputOpen:Boolean,scroll:Boolean,touchpad:Boolean,onPointer:(Int,Float,Float)->Unit,onMove:(Int,Float,Float)->Unit,onKeyDown:(Int)->Unit,onKeyUp:(Int)->Unit,onTapKey:(Int)->Unit,onTypeText:(String)->Unit,modifier:Modifier=Modifier){
    val density=LocalDensity.current
    var zoom by remember { mutableFloatStateOf(1f) }
    var pan by remember { mutableStateOf(Offset.Zero) }
    val pointer by rememberUpdatedState(onPointer)
    val movePointer by rememberUpdatedState(onMove)
    var cursor by remember{mutableStateOf(Offset(.5f,.5f))}
    var lastTap by remember{mutableLongStateOf(0L)}
    val fw=frameHolder.width;val fh=frameHolder.height
    if(fw<=0||fh<=0)return
    val framePainter=remember(frameHolder,frameSeq,fw,fh){
        object:Painter(){
            override val intrinsicSize=Size(fw.toFloat(),fh.toFloat())
            override fun DrawScope.onDraw(){
                frameSeq.value
                val current=frameHolder.buffer?:return
                with(current.painter){draw(size)}
            }
        }
    }
    // 外接键盘：画布拿焦点后普通键逐字上行、功能键点按、Ctrl/Alt/Meta+字母走
    // 按下/抬起配对。已按下集合是唯一配对依据，失焦或离开画布时全部释放，
    // 修饰键不会因为中途抬手顺序变化留在远端按下状态。
    val canvasFocus=remember{FocusRequester()}
    val pressedMods=remember{mutableSetOf<Int>()}
    val pressedKeys=remember{mutableSetOf<Int>()}
    fun releaseAllKeys(){
        val all=pressedMods+pressedKeys;pressedMods.clear();pressedKeys.clear()
        for(code in all)onKeyUp(code)
    }
    LaunchedEffect(inputOpen){if(!inputOpen)canvasFocus.requestFocus()}
    DisposableEffect(Unit){onDispose{releaseAllKeys()}}
    Box(modifier.background(Color.Black).clipToBounds().testTag("remoteDesktopFrame")
        .focusRequester(canvasFocus)
        .onFocusChanged{if(!it.isFocused)releaseAllKeys()}
        .onKeyEvent{event->
            val modCode=when(event.key){
                Key.CtrlLeft->0xffe3;Key.CtrlRight->0xffe4;Key.AltLeft->0xffe9;Key.AltRight->0xffea
                Key.ShiftLeft->0xffe1;Key.ShiftRight->0xffe2;Key.MetaLeft->0xffeb;Key.MetaRight->0xffec
                else->null
            }
            if(modCode!=null){
                when(event.type){
                    KeyEventType.KeyDown->if(pressedMods.add(modCode))onKeyDown(modCode)
                    KeyEventType.KeyUp->if(pressedMods.remove(modCode))onKeyUp(modCode)
                    else->{}
                }
                return@onKeyEvent true
            }
            val special=when(event.key){
                Key.Escape->0xff1b;Key.Tab->0xff09;Key.Enter->0xff0d;Key.NumPadEnter->0xff8d;Key.Backspace->0xff08;Key.Delete->0xffff
                Key.DirectionLeft->0xff51;Key.DirectionRight->0xff53;Key.DirectionUp->0xff52;Key.DirectionDown->0xff54
                Key.MoveHome->0xff50;Key.MoveEnd->0xff57;Key.PageUp->0xff55;Key.PageDown->0xff56;Key.Insert->0xff63
                Key.F1->0xffbe;Key.F2->0xffbf;Key.F3->0xffc0;Key.F4->0xffc1;Key.F5->0xffc2;Key.F6->0xffc3
                Key.F7->0xffc4;Key.F8->0xffc5;Key.F9->0xffc6;Key.F10->0xffc7;Key.F11->0xffc8;Key.F12->0xffc9
                Key.Spacebar->0x20
                else->null
            }
            when(event.type){
                KeyEventType.KeyDown->{
                    if(event.isCtrlPressed||event.isAltPressed||event.isMetaPressed){
                        val code=special?:shortcutLetterCode(event.key)
                        if(code!=null&&pressedKeys.add(code))onKeyDown(code)
                        code!=null
                    }else if(special!=null){onTapKey(special);true}
                    else if(event.utf16CodePoint!=0){onTypeText(String(Character.toChars(event.utf16CodePoint)));true}
                    else false
                }
                KeyEventType.KeyUp->{
                    val code=special?:shortcutLetterCode(event.key)
                    if(code!=null&&pressedKeys.remove(code)){onKeyUp(code);true}
                    // 普通键 KeyDown 已被画布消费；KeyUp 放行会激活仍持有焦点的工具栏按钮（如空格重开输入框）。
                    else code!=null
                }
                else->false
            }
        }.focusable()
        .pointerInput(scroll,touchpad,fw,fh){
            var pendingRelease:Offset?=null
            try{
            awaitEachGesture {
                val down=awaitFirstDown(requireUnconsumed=false)
                runCatching{canvasFocus.requestFocus()}
                var primaryId=down.id
                var start=down.position;var last=start;var downTime=down.uptimeMillis
                var multi=false;var everMulti=false;var dragged=false;var scrolled=false;var multiDistance=0f;var multiEnd=0L;var multiTapPan=0f;var elapsed=0L;var scrollRemainder=0f
                val doubleDrag=touchpad&&!scroll&&down.uptimeMillis-lastTap in 1..300
                if(doubleDrag){pointer(1,cursor.x,cursor.y);dragged=true}
                val fit=min(size.width.toFloat()/fw,size.height.toFloat()/fh)
                val imageWidth=fw*fit;val imageHeight=fh*fit
                fun point(p:Offset):Offset {
                    if(touchpad)return cursor
                    val center=Offset(size.width/2f,size.height/2f);val local=(p-center-pan)/zoom+center
                    return Offset(((local.x-(size.width-imageWidth)/2f)/imageWidth).coerceIn(0f,1f),((local.y-(size.height-imageHeight)/2f)/imageHeight).coerceIn(0f,1f))
                }
                fun releaseDrag(){if(dragged){val p=point(last);pointer(0,p.x,p.y);dragged=false};pendingRelease=null}
                fun rebase(change:PointerInputChange){start=change.position;last=change.position;downTime=change.uptimeMillis;scrollRemainder=0f;multiDistance=0f}
                try{do {
                    val event=awaitPointerEvent();val pressed=event.changes.filter{it.pressed}
                    if(pressed.isEmpty()){
                        // 抬手事件也要记下主触点的位置与时长，否则长按会被当成短按。
                        event.changes.firstOrNull{it.id==primaryId}?.let{last=it.position;elapsed=it.uptimeMillis-downTime}
                        event.changes.forEach{it.consume()}
                        break
                    }
                    val ids=pressed.map{it.id}
                    var primary=pressed.firstOrNull{it.id==primaryId}
                    if(primary==null){
                        // 主触点抬起而其他手指还在：改跟仍在按下的那一根，重建基准。
                        releaseDrag()
                        primary=pressed.first();primaryId=primary.id
                        multi=ids.size>=2;everMulti=everMulti||multi
                        if(ids.size==1){multiEnd=primary.uptimeMillis;multiTapPan=multiDistance}
                        rebase(primary)
                    }else if(ids.size>=2&&!multi){
                        // 第二根手指按下：先释放拖动，再进入多指；基准留在主触点当前位置。
                        releaseDrag();multi=true;everMulti=true;rebase(primary)
                    }else if(ids.size==1&&multi){
                        // 回到单指：重建基准，本次事件就恢复单指移动（delta 为 0，不跳变）。
                        releaseDrag();multi=false;multiEnd=primary.uptimeMillis;multiTapPan=multiDistance;rebase(primary)
                    }
                    if(multi){
                        if(touchpad){
                            val move=event.calculatePan();multiDistance+=move.getDistance();scrollRemainder+=move.y
                            val step=with(density){24.dp.toPx()}
                            val ticks=(scrollRemainder/step).toInt().coerceIn(-10,10)
                            if(ticks!=0){scrolled=true;val button=if(ticks>0)8 else 16;repeat(abs(ticks)){pointer(button,cursor.x,cursor.y);pointer(0,cursor.x,cursor.y)};scrollRemainder-=ticks*step}
                        }else{
                        val next=(zoom*event.calculateZoom()).coerceIn(1f,4f);val move=event.calculatePan()
                        val bound=Offset(max(0f,(imageWidth*next-size.width)/2f),max(0f,(imageHeight*next-size.height)/2f))
                        pan=Offset((pan.x+move.x).coerceIn(-bound.x,bound.x),(pan.y+move.y).coerceIn(-bound.y,bound.y));zoom=next
                        }
                    }else{
                        val change=primary
                        val previous=last;last=change.position;elapsed=change.uptimeMillis-downTime
                        if(touchpad&&!scroll){
                            cursor=Offset((cursor.x+(last.x-previous.x)/max(1f,imageWidth)).coerceIn(0f,1f),(cursor.y+(last.y-previous.y)/max(1f,imageHeight)).coerceIn(0f,1f))
                            // 【P0-1】触摸板移动：只积攒最新位置，按帧合帧发送（PointerBus）
                            movePointer(if(dragged)1 else 0,cursor.x,cursor.y)
                        }
                        if(scroll){
                            scrollRemainder+=last.y-previous.y
                            val ticks=(scrollRemainder/40f).toInt().coerceIn(-10,10)
                            if(ticks!=0){scrolled=true;val p=point(last);val button=if(ticks>0)8 else 16;repeat(abs(ticks)){pointer(button,p.x,p.y);pointer(0,p.x,p.y)};scrollRemainder-=ticks*40f}
                        }
                        if(!touchpad&&!scroll&&(last-start).getDistance()>12f){
                            if(!dragged){val p=point(start);pointer(1,p.x,p.y);dragged=true}
                            // 【P0-1】触屏拖动移动：只积攒最新位置，按帧合帧发送（PointerBus）
                            val p=point(last);movePointer(1,p.x,p.y)
                        }
                    }
                    if(dragged)pendingRelease=point(last) else pendingRelease=null
                    event.changes.forEach{it.consume()}
                }while(true)
                if(!everMulti){
                    val p=point(last);val distance=(last-start).getDistance()
                    if(dragged){pointer(0,p.x,p.y);dragged=false}
                    else if(distance<12f&&!scrolled){val button=if(elapsed>550)4 else 1;pointer(button,p.x,p.y);pointer(0,p.x,p.y);lastTap=down.uptimeMillis+elapsed}
                }else if(touchpad&&!scrolled&&(if(multi)multiDistance else multiTapPan)<with(density){8.dp.toPx()}&&(multi||(multiEnd>0L&&downTime+elapsed-multiEnd in 0L..300L))){pointer(4,cursor.x,cursor.y);pointer(0,cursor.x,cursor.y)}
                }finally{releaseDrag()}
            }
            }finally{
                // pointerInput 被取消时（离开页面、按键变化、父级拦截）再补一次抬起；
                // 正常结束已在 releaseDrag 里清空，不会重复发送。
                val releasePoint=pendingRelease
                if(releasePoint!=null)pointer(0,releasePoint.x,releasePoint.y)
            }
        }){
        Image(painter=framePainter,contentDescription="电脑桌面画面",contentScale=ContentScale.Fit,modifier=Modifier.fillMaxSize().graphicsLayer{scaleX=zoom;scaleY=zoom;translationX=pan.x;translationY=pan.y})
    }
}
