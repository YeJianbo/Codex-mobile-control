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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.pointerInput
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
import net.sp00nz.vncfree.Rfb
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.io.IOException
import kotlin.math.roundToInt
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.max

// 【P0-2·报告 P0-2/§3.2-A/§7-2】帧位图不再进入组合状态：原 DesktopScreenState 携带
// Bitmap（data class 含 Bitmap 属 unstable 状态），每一帧都会触发
// NativeRemoteDesktopContent + DesktopCanvas + 工具栏全量重组。现在位图放进引用
// 固定的 DesktopFrameHolder（remember 持有稳定容器），组合只依赖 frameSeq（Long
// 稳定标量，每帧递增）与 hasFrame（Boolean，仅在有无画面时翻转）。
private class DesktopFrameHolder{
    var bitmap:Bitmap?=null
    var width=0
    var height=0
}
// 【P0-2】DesktopFrame 降级为 IO→UI 线程间的帧载体，不再是状态的一部分。
private data class DesktopFrame(val bitmap:Bitmap,val width:Int,val height:Int)
// 【P0-2】状态只含稳定标量（String/Boolean），不再携带 Bitmap。
private data class DesktopScreenState(val error:String="",val scroll:Boolean=false,val text:String="",val textSending:Boolean=false)

// 【P0-1·报告 P0-3/§4/§7-1】PointerBus：手势层只积攒"最新指针位置"（latest-wins，
// 等价 CONFLATED 通道的合并语义），由 ≤60Hz 的帧同步循环合并发出，move 不再每个
// 触摸样本（60–120Hz）各发一条消息；按下/抬起/滚轮 tick/点击等离散事件不合并、
// 即时入队，且会作废待发 move，保证离散事件与合并 move 的先后顺序（否则"抬起"
// 可能被迟到的旧 move 覆盖，服务器端按键卡住）。仅在 UI 线程访问，无需加锁。
private class PointerBus{
    var hasPending=false
    var pendingMask=0;var pendingX=0;var pendingY=0
    var lastMask=Int.MIN_VALUE;var lastX=Int.MIN_VALUE;var lastY=Int.MIN_VALUE // 最近一次成功入队的 (mask,x,y)，去重基准
    var droppedPointers=0L // 通道满被丢弃的指针事件计数（观测用，报告§5.2），绝不触发断连
}

private class DesktopConnection {
    private val closed=AtomicBoolean(false)
    private var tunnel:NativeVncTunnel?=null
    private var handle=0L
    var droppedInput=0L // 【P0-3】通道满被丢弃的非指针离散事件计数（观测用）
    val input=Channel<(Long)->Unit>(256)
    // 【P0-3·报告 P0-1/§3.2-C/§7-1】通道满绝不 stop()：旧实现 trySend 失败即自杀式
    // 断开整条连接（拖动冻结→黑屏→重连的直接根因之一）。pointer move 经 PointerBus
    // latest-wins 合并后每帧至多入队一条，通道几乎不可能满；离散事件满时丢弃并计数，
    // 保连接优先。RFB PointerEvent 的 mask 是绝对状态、坐标绝对幂等，丢事件可自愈；
    // busyRetry≤5×8s 的既有重试逻辑不受影响。
    fun submit(action:(Long)->Unit){if(!input.trySend(action).isSuccess)droppedInput++}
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
    // 【P0-2】帧位图稳定容器 + 稳定标量状态：新帧到达时只写容器并递增 frameSeq，
    // 不再重建含 Bitmap 的 state（详见 DesktopFrameHolder 注释）。
    val frameHolder=remember{DesktopFrameHolder()}
    val frameSeq=remember{mutableLongStateOf(0L)}
    val hasFrame=remember{mutableStateOf(false)}
    val bus=remember{PointerBus()}
    fun clearFrame(){frameHolder.bitmap=null;frameHolder.width=0;frameHolder.height=0;hasFrame.value=false;frameSeq.value=0L}
    // 【P0-1·P0-3】统一输入发送路径：pointer=离散事件（不合并、即时入队），
    // pointerMove=移动（只覆盖待发槽位，≤60Hz 合帧发送），语义见 PointerBus 注释。
    fun enqueuePointer(mask:Int,px:Int,py:Int):Boolean{
        // 去重：与最近一次成功入队的 (mask,x,y) 完全相同即为服务器端无操作，直接跳过
        // （对齐同库 Windows 端 bin/client.rs:436 模型，报告§4）。离散事件与合并 move
        // 都经过这里，lastSent 始终镜像服务器端已收到的指针状态，去重不会漏发有效事件。
        if(mask==bus.lastMask&&px==bus.lastX&&py==bus.lastY)return true
        // 【P0-3】入队失败只丢弃并计数，绝不 stop()/断开连接。
        val ok=connection.input.trySend{h->Rfb.pointer(h,mask,px,py)}.isSuccess
        if(ok){bus.lastMask=mask;bus.lastX=px;bus.lastY=py}else bus.droppedPointers++
        return ok
    }
    fun pointer(mask:Int,x:Float,y:Float){
        val w=frameHolder.width;val h=frameHolder.height;if(w<=0||h<=0)return
        // 离散指针事件作废待发 move：保证"先 move 后按下/抬起"的顺序不被合并打乱
        bus.hasPending=false
        enqueuePointer(mask,(x*(w-1)).toInt(),(y*(h-1)).toInt())
    }
    fun pointerMove(mask:Int,x:Float,y:Float){
        val w=frameHolder.width;val h=frameHolder.height;if(w<=0||h<=0)return
        // 【P0-1】move 只覆盖最新值（等价 CONFLATED 合并语义），不逐条入队
        bus.hasPending=true;bus.pendingMask=mask;bus.pendingX=(x*(w-1)).toInt();bus.pendingY=(y*(h-1)).toInt()
    }
    fun key(code:Int){connection.submit{h->Rfb.key(h,code,true);Rfb.key(h,code,false)}}
    fun chord(modifier:Int,code:Int){connection.submit{h->Rfb.key(h,modifier,true);try{Rfb.key(h,code,true);Rfb.key(h,code,false)}finally{Rfb.key(h,modifier,false)}}}
    DisposableEffect(connection){onDispose{connection.stop()}}
    LaunchedEffect(connection,active){
        if(!active){clearFrame();return@LaunchedEffect}
        clearFrame();state=state.copy(error="",textSending=false)
        try{
            if(Build.SUPPORTED_ABIS.none{it=="arm64-v8a"||it=="x86_64"})throw IllegalStateException("当前设备架构暂不支持远程桌面")
            if(vm.state.publicUrl.isNotBlank()&&vm.state.activeAddress==vm.state.publicUrl)throw IllegalStateException("请先切换到内网连接")
            val info=vm.threadToolRequest("POST","/api/desktop/session?scale=$scale")
            val tunnel=NativeVncTunnel(vm.desktopGateway(),info.getString("id"));if(!connection.attachTunnel(tunnel))return@LaunchedEffect;tunnel.open()
            // Keep acquisition and freeing in one dispatcher scope: cancellation
            // must not discard a native handle while returning to the UI thread.
            withContext(Dispatchers.IO){
            val handle=Rfb.connect(tunnel.address,"",info.getString("password"),context.filesDir.path)
            var sender:Job?=null;var monitor:Job?=null
            try{
                if(!connection.attach(handle))return@withContext
                ensureActive()
                val lastFrame=AtomicLong(SystemClock.elapsedRealtime())
                sender=launch{try{for(action in connection.input)action(handle)}catch(e:Exception){connection.stop();throw e}}
                monitor=launch{
                    while(isActive){
                        delay(5000)
                        val observed=lastFrame.get()
                        if(SystemClock.elapsedRealtime()-observed>=5000){
                            connection.submit{Rfb.refresh(it)}
                            delay(10000)
                            if(lastFrame.get()==observed){connection.stop();throw IOException("电脑桌面画面响应超时")}
                        }
                    }
                }
                var pixels=IntArray(0);val bitmaps=arrayOfNulls<Bitmap>(2);var which=0
                while(isActive){
                    val frame=withContext(Dispatchers.IO){
                        val size=Rfb.waitFrame(handle);val w=size ushr 16;val h=size and 0xffff
                        lastFrame.set(SystemClock.elapsedRealtime())
                        if(w<=0||h<=0||w.toLong()*h>32000000)throw IllegalStateException("桌面画面尺寸无效")
                        val fresh=pixels.size!=w*h
                        if(fresh){pixels=IntArray(w*h);for(i in bitmaps.indices)bitmaps[i]=Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888)}
                        Rfb.copy(handle,pixels,fresh);which=which xor 1
                        val bitmap=bitmaps[which]!!;bitmap.setPixels(pixels,0,w,0,0,w,h);DesktopFrame(bitmap,w,h)
                    }
                    // 【P0-2】帧落位：只写稳定容器 + 递增稳定标量 frameSeq（画布按序号最小
                    // 重组），工具栏只订阅 hasFrame；不再把 Bitmap 塞回 state 触发全量重组。
                    withContext(Dispatchers.Main){
                        frameHolder.bitmap=frame.bitmap;frameHolder.width=frame.width;frameHolder.height=frame.height
                        hasFrame.value=true;frameSeq.value++
                        state=state.copy(error="")
                    }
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
        // 换连接（重连/改分辨率）时清空旧连接遗留的待发 move 与去重基准
        bus.hasPending=false;bus.lastMask=Int.MIN_VALUE;bus.lastX=Int.MIN_VALUE;bus.lastY=Int.MIN_VALUE
        if(!active)return@LaunchedEffect
        var lastFlush=0L
        while(isActive){
            withFrameNanos{}
            if(!bus.hasPending)continue
            val now=SystemClock.elapsedRealtime()
            if(now-lastFlush<16)continue
            lastFlush=now
            // 入队失败（通道满）保留待发槽位，下一帧重试最新值；不影响连接存活
            if(enqueuePointer(bus.pendingMask,bus.pendingX,bus.pendingY))bus.hasPending=false
        }
    }
    NativeRemoteDesktopContent(state,hasFrame.value,frameHolder,frameSeq,vm.state.connected,scale,{value->if(scale!=value){scale=value;desktopPrefs.edit().putInt("scale",value).apply()}},touchpad,{touchpad=!touchpad;desktopPrefs.edit().putBoolean("touchpad",touchpad).apply()},back,{busyRetry=0;reconnectRetry=0;attempt++},{state=state.copy(scroll=!state.scroll)},
        {state=state.copy(text=it)},::pointer,::pointerMove,::key,::chord,{
            val value=state.text
            if(value.isNotEmpty()&&!state.textSending){
                state=state.copy(textSending=true)
                connection.submit{h->
                    Rfb.typeText(h,value)
                    uiScope.launch{state=state.copy(text=if(state.text==value)"" else state.text,textSending=false)}
                }
            }
        })
}

// 【P0-2】hasFrame/frameHolder/frameSeq 均为稳定参数：本函数不再随新帧重组，
// 只有画布作用域按 frameSeq 最小化重组（见 DesktopCanvas）。
@Composable private fun NativeRemoteDesktopContent(state:DesktopScreenState,hasFrame:Boolean,frameHolder:DesktopFrameHolder,frameSeq:State<Long>,connected:Boolean,scale:Int,onScale:(Int)->Unit,touchpad:Boolean,toggleTouchpad:()->Unit,back:()->Unit,retry:()->Unit,toggleScroll:()->Unit,onText:(String)->Unit,pointer:(Int,Float,Float)->Unit,movePointer:(Int,Float,Float)->Unit,key:(Int)->Unit,chord:(Int,Int)->Unit,onSend:()->Unit){
    var keysOpen by remember{mutableStateOf(false)}
    var scaleOpen by remember{mutableStateOf(false)}
    var inputOpen by rememberSaveable{mutableStateOf(false)}
    var collapsed by rememberSaveable{mutableStateOf(false)}
    var toolbarX by rememberSaveable{mutableFloatStateOf(.5f)}
    var toolbarY by rememberSaveable{mutableFloatStateOf(.95f)}
    var toolbarSize by remember{mutableStateOf(IntSize.Zero)}
    val ready=connected&&hasFrame
    fun closeInput(){inputOpen=false}
    BackHandler(enabled=inputOpen){closeInput()}
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black).testTag("remoteDesktop")){
        val spaceX=(constraints.maxWidth-toolbarSize.width).coerceAtLeast(0).toFloat()
        val spaceY=(constraints.maxHeight-toolbarSize.height).coerceAtLeast(0).toFloat()
        if(hasFrame)DesktopCanvas(frameHolder,frameSeq,state.scroll,touchpad,pointer,movePointer,Modifier.fillMaxSize())
        else Column(Modifier.align(Alignment.Center),horizontalAlignment=Alignment.CenterHorizontally){
            Text(if(connected)state.error.ifBlank{"正在连接电脑桌面…"} else "连接电脑后使用",color=Color.White,fontSize=14.sp)
            if(connected&&state.error.isNotBlank())TextButton(onClick=retry){Text("重试")}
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
                        PopupMenuRow(R.drawable.ic_lucide_terminal,label){keysOpen=false;key(code)}
                    }
                    listOf("全选" to 'a'.code,"复制" to 'c'.code,"粘贴" to 'v'.code).forEach{(label,code)->
                        PopupMenuRow(R.drawable.ic_lucide_terminal,label){keysOpen=false;chord(0xffe3,code)}
                    }
                    PopupMenuRow(R.drawable.ic_lucide_terminal,"切换窗口"){keysOpen=false;chord(0xffe9,0xff09)}
                }
            }
            }
            DesktopToolbarButton(if(collapsed)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,if(collapsed)"展开工具栏" else "收起工具栏",true){collapsed=!collapsed}
        }
        if(inputOpen){
            Dialog(onDismissRequest=::closeInput,properties=DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)){
                val inputFocus=remember{FocusRequester()}
                val keyboard=LocalSoftwareKeyboardController.current
                LaunchedEffect(ready){if(ready){withFrameNanos{};inputFocus.requestFocus();keyboard?.show()}}
                Box(Modifier.fillMaxSize().imePadding().navigationBarsPadding().padding(12.dp),contentAlignment=Alignment.BottomCenter){
                    Row(Modifier.widthIn(max=600.dp).fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(MaterialTheme.colors.surface)
                        .padding(start=8.dp,end=4.dp,bottom=4.dp).testTag("remoteDesktopInput"),verticalAlignment=Alignment.CenterVertically){
                        TextField(state.text,onText,Modifier.weight(1f).focusRequester(inputFocus).testTag("remoteDesktopText"),placeholder={Text("输入文字")},singleLine=true,enabled=ready,
                            keyboardOptions=KeyboardOptions(imeAction=ImeAction.Send),keyboardActions=KeyboardActions(onSend={if(ready&&!state.textSending&&state.text.isNotEmpty())onSend()}))
                        IconButton(onClick=onSend,enabled=ready&&!state.textSending&&state.text.isNotEmpty()){ModernIcon(R.drawable.ic_lucide_arrow_up,"发送文字")}
                        IconButton(onClick={key(0xff0d)},enabled=ready){ModernIcon(R.drawable.ic_lucide_arrow_right,"回车")}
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

// 【P0-2】画布只依赖稳定标量 frameSeq：新帧到达时仅本作用域最小重组（从稳定容器
// 读取位图/尺寸），不再因 unstable 的 Bitmap 状态拖动整棵组合树（报告 P0-2/§3.2-A）。
@Composable private fun DesktopCanvas(frameHolder:DesktopFrameHolder,frameSeq:State<Long>,scroll:Boolean,touchpad:Boolean,onPointer:(Int,Float,Float)->Unit,onMove:(Int,Float,Float)->Unit,modifier:Modifier=Modifier){
    val density=LocalDensity.current
    var zoom by remember { mutableFloatStateOf(1f) }
    var pan by remember { mutableStateOf(Offset.Zero) }
    val pointer by rememberUpdatedState(onPointer)
    val movePointer by rememberUpdatedState(onMove)
    var cursor by remember{mutableStateOf(Offset(.5f,.5f))}
    var lastTap by remember{mutableLongStateOf(0L)}
    frameSeq.value // 订阅帧序号（稳定标量）：驱动本画布按帧最小重组
    val bitmap=frameHolder.bitmap?:return
    val fw=frameHolder.width;val fh=frameHolder.height
    Box(modifier.background(Color.Black).clipToBounds().testTag("remoteDesktopFrame")
        .pointerInput(scroll,touchpad,fw,fh){
            awaitEachGesture {
                val down=awaitFirstDown(requireUnconsumed=false);val start=down.position
                var last=start;var multi=false;var dragged=false;var scrolled=false;var multiDistance=0f;var elapsed=0L;var scrollRemainder=0f
                val doubleDrag=touchpad&&!scroll&&down.uptimeMillis-lastTap in 1..300
                if(doubleDrag){pointer(1,cursor.x,cursor.y);dragged=true}
                val fit=min(size.width.toFloat()/fw,size.height.toFloat()/fh)
                val imageWidth=fw*fit;val imageHeight=fh*fit
                fun point(p:Offset):Offset {
                    if(touchpad)return cursor
                    val center=Offset(size.width/2f,size.height/2f);val local=(p-center-pan)/zoom+center
                    return Offset(((local.x-(size.width-imageWidth)/2f)/imageWidth).coerceIn(0f,1f),((local.y-(size.height-imageHeight)/2f)/imageHeight).coerceIn(0f,1f))
                }
                try{do {
                    val event=awaitPointerEvent();val pressed=event.changes.filter{it.pressed}
                    if(pressed.size>=2){
                        if(dragged){val p=point(last);pointer(0,p.x,p.y);dragged=false};multi=true
                        if(touchpad){
                            val move=event.calculatePan();multiDistance+=move.getDistance();scrollRemainder+=move.y
                            val ticks=(scrollRemainder/with(density){24.dp.toPx()}).toInt().coerceIn(-10,10)
                            if(ticks!=0){scrolled=true;val button=if(ticks>0)8 else 16;repeat(abs(ticks)){pointer(button,cursor.x,cursor.y);pointer(0,cursor.x,cursor.y)};scrollRemainder-=ticks*with(density){24.dp.toPx()}}
                        }else{
                        val next=(zoom*event.calculateZoom()).coerceIn(1f,4f);val move=event.calculatePan()
                        val bound=Offset(max(0f,(imageWidth*next-size.width)/2f),max(0f,(imageHeight*next-size.height)/2f))
                        pan=Offset((pan.x+move.x).coerceIn(-bound.x,bound.x),(pan.y+move.y).coerceIn(-bound.y,bound.y));zoom=next
                        }
                    }else if(!multi){
                        event.changes.firstOrNull()?.let{change->
                            val previous=last;last=change.position;elapsed=change.uptimeMillis-down.uptimeMillis
                            if(change.pressed&&touchpad&&!scroll){
                                cursor=Offset((cursor.x+(last.x-previous.x)/max(1f,imageWidth)).coerceIn(0f,1f),(cursor.y+(last.y-previous.y)/max(1f,imageHeight)).coerceIn(0f,1f))
                                // 【P0-1】触摸板移动：只积攒最新位置，≤60Hz 合帧发送（PointerBus）
                                movePointer(if(dragged)1 else 0,cursor.x,cursor.y)
                            }
                            if(change.pressed&&scroll){
                                scrollRemainder+=last.y-previous.y
                                val ticks=(scrollRemainder/40f).toInt().coerceIn(-10,10)
                                if(ticks!=0){scrolled=true;val p=point(last);val button=if(ticks>0)8 else 16;repeat(abs(ticks)){pointer(button,p.x,p.y);pointer(0,p.x,p.y)};scrollRemainder-=ticks*40f}
                            }
                            if(change.pressed&&!touchpad&&!scroll&&(last-start).getDistance()>12f){
                                if(!dragged){val p=point(start);pointer(1,p.x,p.y);dragged=true}
                                // 【P0-1】触屏拖动移动：只积攒最新位置，≤60Hz 合帧发送（PointerBus）
                                val p=point(last);movePointer(1,p.x,p.y)
                            }
                        }
                    }
                    event.changes.forEach{it.consume()}
                }while(event.changes.any{it.pressed})
                if(!multi){
                    val p=point(last);val distance=(last-start).getDistance()
                    if(dragged){pointer(0,p.x,p.y);dragged=false}
                    else if(distance<12f&&!scrolled){val button=if(elapsed>550)4 else 1;pointer(button,p.x,p.y);pointer(0,p.x,p.y);lastTap=down.uptimeMillis+elapsed}
                }else if(touchpad&&!scrolled&&multiDistance<with(density){8.dp.toPx()}){pointer(4,cursor.x,cursor.y);pointer(0,cursor.x,cursor.y)}
                }finally{if(dragged){val p=point(last);pointer(0,p.x,p.y)}}
            }
        }){
        Image(bitmap.asImageBitmap(),contentDescription="电脑桌面画面",contentScale=ContentScale.Fit,modifier=Modifier.fillMaxSize().graphicsLayer{scaleX=zoom;scaleY=zoom;translationX=pan.x;translationY=pan.y})
    }
}
