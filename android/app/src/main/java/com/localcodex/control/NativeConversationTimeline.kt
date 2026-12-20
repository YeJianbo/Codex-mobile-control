@file:OptIn(androidx.compose.animation.ExperimentalAnimationApi::class, androidx.compose.foundation.ExperimentalFoundationApi::class, androidx.compose.ui.ExperimentalComposeUiApi::class)

package com.localcodex.control

import com.localcodex.control.NativeInk as Ink
import com.localcodex.control.NativeMuted as Muted
import com.localcodex.control.NativeWash as Wash
import com.localcodex.control.NativeAccent as Accent
import com.localcodex.control.NativeControlEase as ControlEase
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlin.math.min

private data class NativeVisibleRow(val block:NativeBlock,val header:Boolean=false,val activity:NativeActivityItem?=null,val inlineActivity:Boolean=false,val receiptCount:Int=0){
    val key:String get()=activity?.let{"${block.key}:activity:${it.key}"}?:block.key
}

/**
 * Expansion guard for the message list. Expanding a turn/tool row inserts or
 * removes LazyColumn items and async detail loads change row heights after the
 * click, which can move the first visible item when rows change above it. The
 * guard snapshots the visible rows (key to viewport offset) before the change
 * and, once layout settles, restores the first surviving anchor row to its
 * captured offset. It never fires while the user or the tail-follow program is
 * scrolling, while history is being restored/paged, or while following latest.
 */
internal fun nativeVisibleAnchorItems(visible:List<Pair<String,Int>>,allowedKeys:Set<String>):List<Pair<String,Int>> =
    visible.filter{it.first in allowedKeys}

internal fun nativeExpansionAnchorTarget(anchors:List<Pair<String,Int>>,rowKeys:List<String>,headerCount:Int):Pair<Int,Int>?{
    if(anchors.isEmpty()||rowKeys.isEmpty())return null
    val indexByKey=rowKeys.withIndex().associate{it.value to it.index}
    val anchor=anchors.firstOrNull{it.first in indexByKey}?:return null
    return (indexByKey.getValue(anchor.first)+headerCount) to -anchor.second
}

internal fun nativeExpansionAnchorDrifted(anchors:List<Pair<String,Int>>,rowKeys:List<String>,currentKey:String?,currentOffset:Int):Boolean{
    if(anchors.isEmpty()||rowKeys.isEmpty())return false
    val keys=rowKeys.toSet()
    val anchor=anchors.firstOrNull{it.first in keys}?:return false
    return currentKey!=anchor.first||kotlin.math.abs(currentOffset-anchor.second)>2
}

private data class NativeTailSnapshot(val layout:LazyListLayoutInfo,val remaining:Int?,val limit:Int)

private data class ExpansionGuardSnapshot(
    val anchors:List<Pair<String,Int>>,val currentKey:String?,val currentOffset:Int?,
    val follow:Boolean,val returningToLatest:Boolean,val restorePending:Boolean,
    val loadingHistory:Boolean,val scrollingToTail:Boolean,val scrollInProgress:Boolean,
    val rows:List<NativeVisibleRow>,
)

internal fun nativeShouldRestoreExpansionAnchor(
    follow:Boolean,scrollInProgress:Boolean,returningToLatest:Boolean,
    restorePending:Boolean,loadingHistory:Boolean,scrollingToTail:Boolean,
    olderAnchorPending:Boolean,
):Boolean = !follow&&!scrollInProgress&&!returningToLatest&&!restorePending&&!loadingHistory&&!scrollingToTail&&!olderAnchorPending

/** Only enter a new follow session at the tail. */
internal fun nativeTailTeleportAllowed(placed:Boolean,nearTail:Boolean,tailVisible:Boolean):Boolean =
    !placed&&!nearTail&&!tailVisible

private class NativeChildKeyList(private val children:List<NativeBlock>):AbstractList<String>(){
    override val size:Int get()=children.size
    override fun get(index:Int):String=children[index].key
}

private class NativeRowKeySetCache {
    private var prevRows:List<NativeVisibleRow> = emptyList()
    private var prevKeys:Set<String> = emptySet()
    fun keysFor(rows:List<NativeVisibleRow>):Set<String>{
        if(rows===prevRows)return prevKeys
        if(rows.size==prevRows.size){
            var same=true
            for(i in rows.indices){
                if(rows[i].key!=prevRows[i].key){same=false;break}
            }
            if(same){prevRows=rows;return prevKeys}
        }
        val set=HashSet<String>(rows.size*2)
        for(row in rows)set.add(row.key)
        prevRows=rows
        prevKeys=set
        return set
    }
}

// Insert correspondence after turn folding so it stays visible even when
// the surrounding tools collapse, without splitting a streamed answer.
internal fun withHuddleMessages(timeline:List<NativeBlock>,messages:List<ChatEvent>,historyStart:String):List<NativeBlock>{
    if(messages.isEmpty())return timeline
    val result=ArrayList<NativeBlock>(timeline.size+messages.size)
    var index=0
    fun insertBefore(at:String?){
        while(index<messages.size){
            val message=messages[index]
            if(at!=null&&(message.createdAt.isBlank()||message.createdAt>=at))break
            if(message.createdAt>=historyStart)result.add(NativeBlock(message.eventId,message))
            index++
        }
    }
    for(block in timeline){
        val at=block.event.createdAt.ifBlank{block.children.firstOrNull()?.event?.createdAt.orEmpty()}
        if(at.isNotBlank())insertBefore(at)
        result.add(block)
    }
    insertBefore(null)
    return result
}

private data class NativeMessageViewState(
    val threadId:String,val events:List<ChatEvent>,val pendingApprovals:List<ChatEvent>,val approvals:Set<String>,
    val approvalResults:Map<String,String>,val desktopAutoApprove:Boolean,
    val running:Boolean,val hasMoreHistory:Boolean,val loadingOlderHistory:Boolean,val loadingHistory:Boolean,
    val pendingMessage:ChatEvent?,val failedMessages:List<ChatEvent>,val historyWindow:Int,val readingKey:String,val sendingStage:String
)
@Composable internal fun NativeMessages(vm:NativeViewModel,sendScrollRequest:Int,unreadResult:Long,conversationVisible:Boolean,bottomInset:Dp=0.dp,topInset:Dp=0.dp,onQuestionOpen:(String)->Unit){
    val liquid=LocalNativeGlassMode.current.floatingChrome
    // The return button samples the opaque chat scene, excluding its own overlay.
    val returnBackdrop=rememberNativeGlassBackdrop(LocalNativeGlassMode.current)
    // Draft, queue and transport changes do not change the conversation rows.
    val s by remember(vm){derivedStateOf{
        val state=vm.state
        NativeMessageViewState(state.threadId,state.events,state.pendingApprovals,state.approvals,state.approvalResults,state.desktopAutoApprove,state.running,
            state.hasMoreHistory,state.loadingOlderHistory,state.loadingHistory,vm.pendingMessage(),vm.failedMessages(),vm.readingHistoryWindow,vm.readingPositionKey(state.threadId),state.sendingStage)
    }}
    val historyFeedback by remember(vm){derivedStateOf{vm.state.let{Triple(it.historyErrors,it.historySyncing&&it.historyErrors.isNotEmpty(),it.connected)}}}
    val list=rememberLazyListState();val scope=rememberCoroutineScope()
    val sceneBackdrop=LocalNativeScrollBackdrop.current
    DisposableEffect(sceneBackdrop,returnBackdrop,list){
        val scrollMotion={list.firstVisibleItemIndex+list.firstVisibleItemScrollOffset}
        val targets=listOfNotNull(sceneBackdrop,returnBackdrop).distinct()
        targets.forEach{it.scrollMotion=scrollMotion}
        onDispose{targets.forEach{if(it.scrollMotion===scrollMotion)it.scrollMotion=null}}
    }
    val positionKey=s.readingKey
    val savedPosition=remember(positionKey){vm.readingPositions.get(positionKey)}
    var restorePending by remember(s.threadId){mutableStateOf(savedPosition!=null&&!savedPosition.followLatest)}
    var scrollingToTail by remember(s.threadId){mutableStateOf(false)}
    val olderAnchor=remember(s.threadId){arrayOfNulls<List<Pair<String,Int>>>(1)}
    var handledSendScrollRequest by remember(s.threadId){mutableIntStateOf(sendScrollRequest)}
    val sendingNow=sendScrollRequest!=handledSendScrollRequest
    // Keep the pending bubble, confirmed events and running state in the same frame.
    // Only a gesture or an outstanding older page needs the last committed snapshot.
    val committed=remember(s.threadId){arrayOf(s)}
    val holdPage=olderAnchor[0]!=null&&s.loadingOlderHistory
    val holdGesture=list.isScrollInProgress&&!scrollingToTail
    val page=if(!sendingNow&&(holdGesture||holdPage))committed[0] else s
    val displayedEvents=page.events
    val displayedHasMore=page.hasMoreHistory
    val displayedLoadingOlder=page.loadingOlderHistory||holdPage
    SideEffect{committed[0]=page}
    val endTolerance=with(LocalDensity.current){8.dp.roundToPx()}
    val atLatest by remember(list,endTolerance){derivedStateOf{
        val info=list.layoutInfo
        val last=info.visibleItemsInfo.lastOrNull()
        // Content beneath the floating dock is still inside the LazyColumn's
        // viewport. It must clear the reserved padding before following resumes.
        val readableEnd=info.viewportEndOffset-info.afterContentPadding
        // The final 1dp activity spacer is not conversation content.
        !list.canScrollForward || (last!=null&&last.index>=info.totalItemsCount-2&&last.offset+last.size-readableEnd<=endTolerance)
    }}
    var follow by remember(s.threadId){mutableStateOf(savedPosition?.followLatest?:true)}
    var resumeAtBottom by remember(s.threadId){mutableStateOf(false)}
    var returningToLatest by remember(s.threadId){mutableStateOf(false)}
    val sidebarRefreshing by remember(vm){derivedStateOf{vm.state.loadingSidebar}}
    val hasLayoutItems by remember(list){derivedStateOf{list.layoutInfo.totalItemsCount>0}}
    val readableConversation=conversationVisible&&vm.uiForeground&&!s.loadingHistory&&!s.running&&displayedEvents===s.events&&hasLayoutItems
    val watchUnread=unreadResult>0&&readableConversation
    LaunchedEffect(s.threadId,watchUnread,if(watchUnread)Triple(unreadResult,sidebarRefreshing,s.events) else null,if(watchUnread)vm.readableHistory else 0L){
        if(watchUnread){delay(250);vm.markResultRead(s.threadId)}
    }
    val pendingMessage=page.pendingMessage
    val failedMessages=page.failedMessages
    val progressLabel=remember(s.loadingHistory,pendingMessage,page.sendingStage){
        if(!s.loadingHistory&&(pendingMessage!=null||page.sendingStage.isNotBlank()))page.sendingStage.ifBlank{"正在确认发送"} else null
    }
    val desktopTaskCount by remember(vm){derivedStateOf{vm.desktopRunningTaskCount()}}
    val runningTaskCount=desktopTaskCount?:remember(displayedEvents,s.threadId,page.running){
        nativeAgyRunningTaskCount(displayedEvents,s.threadId,page.running)
    }
    // The processing row's count comes from repeatedly refreshed snapshots and
    // flaps 0<->N while a turn runs; mounting/unmounting the tail row on every
    // flap shoves the whole viewport back and forth. Once shown in a turn it
    // stays (with a neutral label when the count drops) until the turn ends.
    var processingShown by remember(s.threadId){mutableStateOf(false)}
    val processingLabel=if(runningTaskCount>0)"$runningTaskCount 个任务运行中" else progressLabel
    SideEffect{processingShown=page.running&&(processingShown||processingLabel!=null)}
    val showProcessing=processingLabel!=null||(processingShown&&page.running)
    val shownProcessingLabel=processingLabel?:"任务运行中"
    // The timeline is rebuilt for every streaming delta. Rows whose content did not
    // move keep their previous instance, so items(visibleRows) keeps the same keys
    // and skips recomposing rows that only look unchanged.
    val blockStability=remember(s.threadId){NativeRowStability<NativeBlock>{it.key}}
    val timelineCache=remember(s.threadId){NativeTimelineCache()}
    val huddleEvents=rememberHuddleTimeline(vm,s.threadId,conversationVisible)
    val committedMail=remember(s.threadId){arrayOf(huddleEvents)}
    val mail=when{
        s.loadingHistory&&displayedEvents.isEmpty()->emptyList()
        holdGesture&&!sendingNow->committedMail[0]
        else->huddleEvents
    }
    val derivedBlocks=remember(displayedEvents,displayedHasMore,mail,s.pendingApprovals,s.approvals,s.approvalResults,s.desktopAutoApprove,page.running,pendingMessage,failedMessages){
        val pendingIds=if(s.pendingApprovals.isEmpty())emptySet() else s.pendingApprovals.mapTo(HashSet(s.pendingApprovals.size*2)){it.approvalId}
        val visibleEvents=if(displayedEvents.none{it.type=="approval.requested"})displayedEvents
            else nativeApprovalTimelineEvents(displayedEvents,pendingIds,s.approvals,s.approvalResults,s.desktopAutoApprove)
        val timelineInput=if(s.pendingApprovals.isEmpty())visibleEvents else {
            val existing=HashSet<String>()
            for(e in displayedEvents)if(e.approvalId.isNotBlank())existing.add(e.approvalId)
            val extraPending=s.pendingApprovals.filter{it.approvalId !in existing&&it.approvalId !in s.approvals}
            if(extraPending.isEmpty())visibleEvents else visibleEvents+extraPending
        }
        val base=timelineCache.resolve(timelineInput,s.threadId,running=page.running)
        val historyStart=if(displayedHasMore)displayedEvents.firstOrNull{it.createdAt.isNotBlank()}?.createdAt.orEmpty() else ""
        val timeline=withHuddleMessages(base,mail,historyStart)
        var anyOutgoing=false
        for(block in timeline){
            if(vm.outgoingKey(block.event)!=null){anyOutgoing=true;break}
        }
        if(!anyOutgoing&&failedMessages.isEmpty()&&pendingMessage==null)timeline
        else ArrayList<NativeBlock>(timeline.size+failedMessages.size+(if(pendingMessage!=null)1 else 0)).apply{
            for(block in timeline){
                val key=vm.outgoingKey(block.event)
                add(if(key!=null)block.copy(key=key) else block)
            }
            for(msg in failedMessages)add(NativeBlock(msg.eventId,msg))
            if(pendingMessage!=null)add(NativeBlock(pendingMessage.eventId,pendingMessage))
        }
    }
    val blocks=remember(blockStability,derivedBlocks){blockStability.stabilize(derivedBlocks)}
    val rowStability=remember(s.threadId){NativeRowStability<NativeVisibleRow>{it.key}}
    val activityItemsCache=remember(s.threadId){java.util.IdentityHashMap<NativeBlock,Pair<Boolean,List<NativeActivityItem>>>()}
    val visibleRows by remember(vm,s.threadId,blocks,page.running,rowStability){derivedStateOf{
        val lastActivityBlock=if(page.running)blocks.lastOrNull{it.activities.isNotEmpty()||it.children.isNotEmpty()} else null
        rowStability.stabilize(buildList{
            fun append(block:NativeBlock){
                nativeSingleProcessChild(block)?.let{append(it);return}
                if(block.children.isNotEmpty()){
                    add(NativeVisibleRow(block,header=true))
                    if(vm.timelineTurnDisclosure(block.event.threadId,block.key,NativeChildKeyList(block.children)).value)block.children.forEach{append(it)}
                }else if(block.activities.isNotEmpty()){
                    add(NativeVisibleRow(block))
                    if(nativeActivityDisclosure(vm,block).value){
                        val itemRunning=page.running&&block===lastActivityBlock&&!block.activities.any{it.type=="turn.completed"}
                        // 同组换尾后占位先到、新组未回填时，用已缓存的旧版真实
                        // 成员顶住展开行：行不消失，已展开的长工具阅读位置不被
                        // 推到列表底部；新组到达后按原 key 一次替换。
                        val canMemoize=block.activities.none{it.activityGroupId.isNotBlank()}
                        val cached=if(canMemoize)activityItemsCache[block]?.takeIf{it.first==itemRunning}?.second else null
                        val entries=cached?:nativeActivityItemsWithFallback(block.activities,itemRunning){vm.fallbackActivityGroup(it)}.also{
                            if(canMemoize){
                                if(activityItemsCache.size>256)activityItemsCache.clear()
                                activityItemsCache[block]=itemRunning to it
                            }
                        }
                        entries.forEach{entry->
                            val inline=entries.size==1&&(entry.hasDetails||entry.deferred||entry.files.isNotEmpty())
                            add(NativeVisibleRow(block,activity=entry,inlineActivity=inline))
                        }
                    }
                }else{
                    add(NativeVisibleRow(block))
                }
            }
            var start=0
            while(start<blocks.size){
                val first=blocks[start]
                val end=receiptRunEnd(blocks,start)
                if(end==start+1)append(first)
                else{
                    // The first key survives new arrivals; only the latest preview changes.
                    val key="receipts:${first.key}"
                    add(NativeVisibleRow(blocks[end-1].copy(key=key),receiptCount=end-start))
                    if(vm.timelineDisclosure(first.event.threadId,"receiptGroup",key).value){
                        for(index in start until end)append(blocks[index])
                    }
                }
                start=end
            }
        })
    }}
    val keySetCache=remember(s.threadId){NativeRowKeySetCache()}
    val blockKeys=remember(visibleRows,keySetCache){keySetCache.keysFor(visibleRows)}
    val latestBlockKeys by rememberUpdatedState(blockKeys)
    // Captured at the moment the user expands/collapses a row, before the
    // disclosure state flips layout. Re-armed by every expansion click and
    // tracked through user scrolling (see updateExpansionAnchor below); the
    // guard effect further down restores this anchor after async detail
    // loads change row heights, instead of letting the viewport drift.
    var expansionAnchor by remember(s.threadId){mutableStateOf<List<Pair<String,Int>>?>(null)}
    fun captureExpansionAnchor(){
        val snapshot=nativeVisibleAnchorItems(list.layoutInfo.visibleItemsInfo.map{it.key.toString() to it.offset},latestBlockKeys)
        if(snapshot.isNotEmpty())expansionAnchor=snapshot
    }
    // Any row expansion stops tail following first: with follow=true the tail
    // effect would chase the newly inserted rows and drag the reading
    // position down in chunks as each async detail lands.
    val onUserExpansionCallback=remember(list,s.threadId){ {follow=false;resumeAtBottom=false;captureExpansionAnchor()} }
    fun onUserExpansion()=onUserExpansionCallback()
    val updateExpansionAnchor by rememberUpdatedState({
        if(expansionAnchor!=null){
            val snapshot=nativeVisibleAnchorItems(list.layoutInfo.visibleItemsInfo.map{it.key.toString() to it.offset},latestBlockKeys)
            if(snapshot.isNotEmpty())expansionAnchor=snapshot
        }
    })
    val readingState=rememberUpdatedState(Triple(s.loadingHistory,restorePending,follow))
    val readingWindow=rememberUpdatedState(s.historyWindow)
    val olderHeaderPresent by rememberUpdatedState(displayedHasMore||displayedLoadingOlder)
    // Capture the owning thread now: onDispose runs after vm.state has moved
    // on (thread switch / new-thread), so reading live s.threadId would save
    // under the wrong thread or, for a blank new-thread state, drop the save.
    val closingThreadId=s.threadId
    DisposableEffect(positionKey,list){onDispose{
        val (loading,pending,following)=readingState.value
        if(!loading&&!pending){
            val row=list.layoutInfo.visibleItemsInfo.firstOrNull{it.key!="older"&&it.key!="activity"&&it.key!="historySkeleton"}
            if(row!=null&&closingThreadId.isNotBlank())vm.readingPositions.save(positionKey,NativeReadingPosition(row.key.toString(),(row.index-if(olderHeaderPresent)1 else 0).coerceAtLeast(0),-row.offset,following,readingWindow.value))
        }
    }}
    SideEffect{
        if(!sendingNow&&restorePending&&!s.loadingHistory&&displayedEvents==s.events&&visibleRows.isNotEmpty()){
            val saved=savedPosition!!
            val header=if(displayedHasMore||displayedLoadingOlder)1 else 0
            val found=visibleRows.indexOfFirst{it.key==saved.anchorKey}
            val index=(if(found>=0)found else saved.fallbackIndex.coerceIn(0,visibleRows.lastIndex))+header
            list.requestScrollToItem(index,saved.scrollOffset)
            restorePending=false
        }
    }

    fun loadOlder(){
        if(s.loadingOlderHistory||!s.hasMoreHistory)return
        follow=false;resumeAtBottom=false;expansionAnchor=null
        // Keep a message in view; the paging button itself may disappear.
        olderAnchor[0]=list.layoutInfo.visibleItemsInfo.filter{it.key in blockKeys}.map{it.key.toString() to it.offset}.takeIf{it.isNotEmpty()}
        vm.loadOlderHistory()
        if(!vm.state.loadingOlderHistory)olderAnchor[0]=null
    }
    val updateOlderAnchor by rememberUpdatedState({
        if(olderAnchor[0]!=null){
            list.layoutInfo.visibleItemsInfo.filter{it.key in blockKeys}.map{it.key.toString() to it.offset}
                .takeIf{it.isNotEmpty()}?.let{olderAnchor[0]=it}
        }
    })
    val requestOlder by rememberUpdatedState({loadOlder()})
    val canPage by rememberUpdatedState(s.hasMoreHistory&&!s.loadingOlderHistory&&!s.loadingHistory)
    var readingOlder by remember(s.threadId){mutableStateOf(false)}
    var olderPageArmed by remember(s.threadId){mutableStateOf(true)}
    val scrollConnection=remember(s.threadId){object:NestedScrollConnection{
        // Reading stays detached from streaming until the user explicitly returns to latest.
        override fun onPreScroll(available:Offset,source:NestedScrollSource):Offset{
            if(source==NestedScrollSource.Drag&&available.y!=0f){readingOlder=available.y>0;resumeAtBottom=available.y<0;follow=false;restorePending=false}
            return Offset.Zero
        }
        override fun onPostScroll(consumed:Offset,available:Offset,source:NestedScrollSource):Offset{
            updateOlderAnchor()
            // While the expansion guard is armed it tracks the user's own
            // scrolling, so a later async height change restores to where the
            // user actually stopped, not where they clicked earlier.
            updateExpansionAnchor()
            if(source==NestedScrollSource.Drag&&resumeAtBottom&&!returningToLatest&&!readingOlder&&consumed.y+available.y<0&&atLatest)follow=true
            return Offset.Zero
        }
        override suspend fun onPostFling(consumed:androidx.compose.ui.unit.Velocity,available:androidx.compose.ui.unit.Velocity):androidx.compose.ui.unit.Velocity{
            // The older header can enter the viewport on the final fling layout.
            // Keep the gesture intent until that layout is committed, then expire it.
            if(readingOlder){
                withFrameNanos{}
                if(list.layoutInfo.visibleItemsInfo.any{it.key=="older"}&&canPage&&olderPageArmed){
                    olderPageArmed=false
                    requestOlder()
                }
                readingOlder=false
            }else if(resumeAtBottom&&!returningToLatest){
                // A later fold can shorten the list after a fling has stopped.
                // Only the gesture itself may re-enable following.
                val reachedEnd=!list.canScrollForward&&atLatest
                withFrameNanos{}
                if(reachedEnd&&resumeAtBottom&&!list.canScrollForward&&atLatest)follow=true
                resumeAtBottom=false
            }
            return androidx.compose.ui.unit.Velocity.Zero
        }
    }}
    LaunchedEffect(s.threadId){
        snapshotFlow{
            val olderVisible=list.layoutInfo.visibleItemsInfo.any{it.key=="older"}
            Triple(olderVisible,readingOlder,canPage)
        }.collect{(olderVisible,reading,canLoad)->
            // A new gesture may request the next page even if the header never left view.
            if(!olderVisible||!canLoad)olderPageArmed=true
            if(olderVisible&&reading&&canLoad&&olderPageArmed){
                olderPageArmed=false
                readingOlder=false
                requestOlder()
            }
        }
    }
    SideEffect{
        if(sendingNow){
            handledSendScrollRequest=sendScrollRequest
            expansionAnchor=null
            olderAnchor[0]=null
            restorePending=false
            returningToLatest=false
            readingOlder=false
            resumeAtBottom=false
            follow=true
        }
        val olderAnchors=olderAnchor[0]
        if(olderAnchors!=null&&!s.loadingOlderHistory&&!displayedLoadingOlder&&!list.isScrollInProgress&&displayedEvents===s.events){
            val current=list.layoutInfo.visibleItemsInfo.filter{it.key in blockKeys}.map{it.key.toString() to it.offset}
            val anchor=current.firstOrNull()?:olderAnchors.firstOrNull{candidate->blockKeys.contains(candidate.first)}
            val index=visibleRows.indexOfFirst{it.key==anchor?.first}
            if(index>=0&&anchor!=null)list.requestScrollToItem(index+if(displayedHasMore||displayedLoadingOlder)1 else 0,-anchor.second)
            olderAnchor[0]=null
        }
    }
    // A single owner positions the tail. While reading, LazyColumn keeps the
    // first visible key and offset. Never replay an old follow anchor on send.
    val previousRows=remember(s.threadId){arrayOfNulls<List<NativeVisibleRow>>(1)}

    val beforeBackfill=remember(s.threadId){arrayOfNulls<LazyListLayoutInfo>(1)}
    SideEffect{
        val previous=previousRows[0]
        val mailChanged=committedMail[0]!=mail
        committedMail[0]=mail
        if(!follow)beforeBackfill[0]=null
        if(!sendingNow&&(previous===visibleRows||s.loadingHistory))return@SideEffect
        previousRows[0]=visibleRows
        if(returningToLatest||restorePending||olderAnchor[0]!=null||visibleRows.isEmpty())return@SideEffect
        val initial=previous.isNullOrEmpty()
        if(!follow){
            // Completion can fold the first visible tool into a process header.
            // Pin the first surviving row before measure, never a stale list index.
            if(!initial&&!list.isScrollInProgress&&expansionAnchor==null){
                val old=list.layoutInfo.visibleItemsInfo
                val anchor=old.firstOrNull{it.key in blockKeys}
                if(anchor!=null){
                    val header=if(displayedHasMore||displayedLoadingOlder)1 else 0
                    if(visibleRows.getOrNull(anchor.index-header)?.key!=anchor.key||anchor!=old.firstOrNull()){
                        val index=visibleRows.indexOfFirst{it.key==anchor.key}
                        if(index>=0)list.requestScrollToItem(header+index,-anchor.offset)
                    }
                }
            }
            return@SideEffect
        }
        val lastKey=previous?.lastOrNull()?.key
        val batch=visibleRows.size>=2&&visibleRows.last().key!=lastKey&&
            visibleRows[visibleRows.lastIndex-1].key!=lastKey&&
            (lastKey==null||lastKey in blockKeys||visibleRows.size>previous.size+1)
        beforeBackfill[0]=if(!sendingNow&&!initial&&(mailChanged||batch||!page.running&&pendingMessage==null))list.layoutInfo else null
        if(sendingNow||initial){
            val header=if(displayedHasMore||displayedLoadingOlder)1 else 0
            list.requestScrollToItem(header+visibleRows.size+(if(showProcessing)1 else 0))
        }
    }
    LaunchedEffect(s.threadId,follow){
        if(!follow)return@LaunchedEffect
        snapshotFlow{
            if(list.isScrollInProgress||returningToLatest||restorePending)return@snapshotFlow null
            val layout=list.layoutInfo
            if(layout.totalItemsCount<=1)return@snapshotFlow null
            val end=layout.viewportEndOffset-layout.afterContentPadding
            val tail=layout.visibleItemsInfo.lastOrNull()?.takeIf{it.key=="activity"}
            NativeTailSnapshot(layout,tail?.let{it.offset+it.size-end},end.coerceAtLeast(0)/2)
        }.collect{target->
            if(target==null||!follow||list.isScrollInProgress||target.layout!==list.layoutInfo)return@collect
            val distance=target.remaining
            val backfill=beforeBackfill[0]
            if(backfill===target.layout)return@collect
            beforeBackfill[0]=null
            if(!list.canScrollForward)return@collect
            if(backfill!=null&&(distance==null||distance>target.limit)){
                follow=false
                resumeAtBottom=false
                return@collect
            }
            // A growing reply can fill the viewport in one update. Do not
            // animate through intervening rows or scroll backwards on shrink.
            if(distance==null){
                list.requestScrollToItem(target.layout.totalItemsCount-1)
            }else if(distance>endTolerance){
                scrollingToTail=true
                try{list.scrollBy(distance.toFloat())}finally{scrollingToTail=false}
            }
        }
    }
    val latestVisibleRows by rememberUpdatedState(visibleRows)
    // Restore the pre-expansion reading position after rows are inserted/
    // removed or async details change heights. snapshotFlow re-evaluates on
    // every layout, so a change that lands while a scroll is in progress is
    // handled once that scroll settles instead of being dropped.
    LaunchedEffect(s.threadId){
        snapshotFlow{
            val anchors=expansionAnchor?:return@snapshotFlow null
            val info=list.layoutInfo
            val current=info.visibleItemsInfo.firstOrNull{it.key.toString() in latestBlockKeys}
            ExpansionGuardSnapshot(
                anchors=anchors,
                currentKey=current?.key?.toString(),
                currentOffset=current?.offset,
                follow=follow,returningToLatest=returningToLatest,
                restorePending=restorePending,loadingHistory=s.loadingHistory,
                scrollingToTail=scrollingToTail,scrollInProgress=list.isScrollInProgress,
                rows=latestVisibleRows,
            )
        }.collect{guard->
            if(guard==null)return@collect
            val anchors=guard.anchors
            if(guard.follow||guard.restorePending||guard.loadingHistory){expansionAnchor=null;return@collect}
            if(!nativeShouldRestoreExpansionAnchor(
                    follow=guard.follow,scrollInProgress=guard.scrollInProgress,
                    returningToLatest=guard.returningToLatest,restorePending=guard.restorePending,
                    loadingHistory=guard.loadingHistory,scrollingToTail=guard.scrollingToTail,
                    olderAnchorPending=olderAnchor[0]!=null))return@collect
            val offset=guard.currentOffset?:return@collect
            val rowKeys=guard.rows.map{it.key}
            if(!nativeExpansionAnchorDrifted(anchors,rowKeys,guard.currentKey,offset))return@collect
            val target=nativeExpansionAnchorTarget(anchors,rowKeys,if(olderHeaderPresent)1 else 0)?:return@collect
            list.requestScrollToItem(target.first,target.second)
        }
    }
    val connected=historyFeedback.third
    LaunchedEffect(s.threadId,connected,vm.activityLoadEpoch){
        if(!connected||s.threadId.isBlank())return@LaunchedEffect
        snapshotFlow{
            val rows=latestVisibleRows
            val header=if(olderHeaderPresent)1 else 0
            val visible=list.layoutInfo.visibleItemsInfo
            var result:MutableList<String>?=null
            var seen:HashSet<String>?=null
            for(item in visible){
                val activity=rows.getOrNull(item.index-header)?.takeIf{it.key==item.key}?.activity?:continue
                if(activity.type!="reasoning.summary"||!activity.deferred)continue
                for(id in activity.eventIds){
                    if(id.isBlank())continue
                    val set=seen?:HashSet<String>().also{seen=it}
                    if(set.add(id)){
                        val listOut=result?:ArrayList<String>(8).also{result=it}
                        listOut.add(id)
                        if(listOut.size>=40)return@snapshotFlow listOut
                    }
                }
            }
            result?:emptyList()
        }.distinctUntilChanged().collect{ids->
            if(ids.isNotEmpty())vm.loadActivityDetails(s.threadId,ids,retry=false)
        }
    }
    val showReturnToLatest = !follow&&!atLatest&&!returningToLatest
    // 流式排版高峰期“不在底部”可能只维持一两帧；FAB 延迟出现避免闪现，隐藏保持即时。
    var returnToLatestVisible by remember{mutableStateOf(false)}
    LaunchedEffect(showReturnToLatest){
        if(showReturnToLatest){delay(400);returnToLatestVisible=!follow&&!atLatest&&!returningToLatest}
        else returnToLatestVisible=false
    }
    val context=LocalContext.current
    val ink=Ink.toArgb();val wash=Wash.toArgb();val surface=MaterialTheme.colors.surface.toArgb()
    // Reuse the renderer and bounded Markdown cache across conversation switches.
    val renderer=LocalChatMarkwon.current?:remember(context,ink,wash,surface,vm){nativeMarkwon(context,vm::openOutput,ink,wash,surface)}
    val markdownCache=LocalChatMarkdownCache.current?:remember(renderer){NativeMarkdownRenderCache(renderer,background={nativeMarkwon(context,vm::openOutput,ink,wash,surface)})}
    var selectionDocument by remember(s.threadId){mutableStateOf<Triple<String,String,Int>?>(null)}
    selectionDocument?.let{(document,anchor,start)->NativeTextSelection(document,anchor,start){selectionDocument=null}}
    val latestBlocks by rememberUpdatedState(blocks)
    CompositionLocalProvider(LocalChatMarkwon provides renderer,LocalChatMarkdownCache provides markdownCache,LocalNativeTextSelection provides null){
    Column(Modifier.fillMaxSize()){
    Box(Modifier.weight(1f).fillMaxWidth()){
        // Blurring glyphs on a transparent layer leaves the original sharp text
        // visible through its alpha. Include the chat backing in the same sample.
        Box(Modifier.fillMaxSize().nativeGlassSource(returnBackdrop).nativeGlassBackdrop()){
        LazyColumn(state=list,modifier=Modifier.testTag("messages").fillMaxSize().then(if(liquid)Modifier.nativeConversationEdgeFade(topInset,bottomInset) else Modifier).nestedScroll(scrollConnection),contentPadding=PaddingValues(start=18.dp,end=18.dp,top=4.dp+topInset,bottom=4.dp+bottomInset),verticalArrangement=Arrangement.spacedBy(8.dp)){
            if(s.loadingHistory&&blocks.isEmpty())item(key="historySkeleton"){HistorySkeleton()}
            if(!s.loadingHistory&&blocks.isEmpty())item(key="empty"){NativeWelcome(vm.state.harness)}
            if(displayedHasMore||displayedLoadingOlder)item(key="older"){
                Box(Modifier.fillMaxWidth().height(48.dp),contentAlignment=Alignment.Center){
                    Crossfade(displayedLoadingOlder,animationSpec=tween(160,easing=ControlEase),label="olderHistoryLoading"){loading->
                        if(loading)CircularProgressIndicator(Modifier.size(16.dp),strokeWidth=2.dp,color=Muted)
                        else TextButton(onClick={loadOlder()},enabled=!vm.state.historySyncing,modifier=Modifier.fillMaxWidth().height(48.dp)){Text("查看更早记录",fontSize=13.sp,color=Muted)}
                    }
                }
            }
            items(visibleRows,key={it.key},contentType={if(it.header)"turnHeader" else if(it.activity!=null)"activityDetail" else if(it.block.activities.isNotEmpty())"tools" else it.block.event.type}){row->
                if(row.receiptCount>1)NativeReceiptGroup(row.block,row.receiptCount,vm,onUserExpansionCallback)
                else if(row.header)NativeCompletedTurnRow(vm,row.block,onUserExpansionCallback)
                else if(row.activity!=null){
                    NativeActivityDetail(vm,row.activity,row.block.event.threadId,row.block.key,inline=row.inlineActivity,onRead=onUserExpansionCallback)
                }
                else {
                    val blockKey=row.block.key
                    val hasReplyScope=row.block.event.type=="message.delta"&&row.block.replyScope.isNotBlank()
                    val selectReply=remember(blockKey,hasReplyScope){
                        if(!hasReplyScope)null
                        else {anchor:String->
                            val reply=nativeReplySelection(latestBlocks,blockKey)
                            if(reply!=null){
                                val within=reply.blockText.indexOf(anchor).coerceAtLeast(0)
                                selectionDocument=Triple(reply.document,anchor,reply.blockStart+within)
                            }
                        }
                    }
                    CompositionLocalProvider(LocalNativeTextSelection provides selectReply){
                        NativeTimelineBlock(vm,row.block,onQuestionOpen,onUserExpansionCallback,inlineActivities=false)
                    }
                }
            }
            // 「等待回复」不再单独占一行：运行计时行已经说明状态。
            if(showProcessing)item(key="processing"){
                NativeChatProcessing(shownProcessingLabel,Modifier.testTag(if(runningTaskCount>0)"desktopRunningTasks" else "chatProcessing"))
            }
            // 运行计时与待办是消息流的最后一行：跟内容一起滚动，不固定在输入框上。
            item(key="activity") {Spacer(Modifier.height(1.dp))}
        }
        }

        if(historyFeedback.first.isNotEmpty())Box(Modifier.align(Alignment.TopCenter).padding(start=18.dp,end=18.dp,top=topInset+4.dp)){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides returnBackdrop){
            NativeHistoryFeedback(historyFeedback.first,historyFeedback.second,historyFeedback.third,vm::retryHistory)
            }
        }
        androidx.compose.animation.AnimatedVisibility(visible=returnToLatestVisible,modifier=Modifier.align(Alignment.BottomCenter).padding(start=8.dp,end=8.dp,top=8.dp,bottom=bottomInset+8.dp),enter=if(liquid)fadeIn(tween(140)) else fadeIn(tween(140))+scaleIn(initialScale=0.92f,animationSpec=tween(140)),exit=if(liquid)fadeOut(tween(100)) else fadeOut(tween(100))+scaleOut(targetScale=0.92f,animationSpec=tween(100))){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides (returnBackdrop?:LocalNativeGlassBackdrop.current)){
            val fabHaptics=rememberHaptics()
            SmallFloatingActionButton(onClick={
                fabHaptics.virtualKey()
                expansionAnchor=null
                restorePending=false
                returningToLatest=true
                scope.launch{
                    try{
                        list.animateScrollToItem((list.layoutInfo.totalItemsCount-1).coerceAtLeast(0))
                        follow=true
                    }catch(_:kotlinx.coroutines.CancellationException){
                        // A direct swipe takes priority over the programmatic return.
                    }finally{returningToLatest=false}
                }
            },modifier=Modifier){ModernIcon(R.drawable.ic_lucide_arrow_down,"回到最新",Modifier.size(22.dp))}
            }
        }
    }
}
}
}
@Composable private fun NativeHistoryFeedback(errors:Map<String,String>,retrying:Boolean,connected:Boolean,onRetry:()->Unit){
    if(errors.isEmpty())return
    var details by remember{mutableStateOf(false)}
    val labels=mapOf("history" to "会话记录","approvals" to "审批","queue" to "待发任务")
    val parts=errors.keys.mapNotNull{labels[it]}.joinToString("、").ifBlank{"会话状态"}
    val summary=if(retrying)"正在更新会话状态" else nativeErrorSummary(errors.values.joinToString("\n"))
    NativeNoticeSurface(if(retrying)Accent else AppColor.StatusWarning,Modifier.fillMaxWidth().testTag("historyFeedback")){
        Row(Modifier.fillMaxWidth().heightIn(min=52.dp).clickable{details=true}.padding(horizontal=12.dp,vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
            ModernIcon(R.drawable.ic_lucide_circle_alert,null,Modifier.size(17.dp),if(retrying)Accent else AppColor.StatusWarning)
            Column(Modifier.weight(1f).padding(start=9.dp),verticalArrangement=Arrangement.spacedBy(2.dp)){
                Text(summary,color=Ink,fontSize=13.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
                Text(parts,color=Muted,fontSize=11.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
            }
            if(connected)TextButton(onClick=onRetry,enabled=!retrying,modifier=Modifier.testTag("retryHistory")){
                Text(if(retrying)"更新中" else "重试",fontSize=12.sp)
            }else ModernIcon(R.drawable.ic_lucide_chevron_right,"查看更新状态",Modifier.padding(start=8.dp).size(16.dp),Muted)
        }
    }
    if(details)Sheet("同步状态",{details=false}){
        Column(verticalArrangement=Arrangement.spacedBy(16.dp)){
            errors.entries.groupBy{it.value}.forEach{(detail,entries)->key(entries.map{it.key}){
                Column(verticalArrangement=Arrangement.spacedBy(6.dp)){
                    Text(entries.mapNotNull{labels[it.key]}.joinToString("、").ifBlank{"会话状态"},fontSize=13.sp,fontWeight=FontWeight.Medium)
                    NativeErrorDetail(ChatEvent(type="error",threadId="",eventId="sync:"+entries.joinToString(":"){it.key},detail=detail))
                }
            }}
            if(connected)TextButton(onClick=onRetry,enabled=!retrying){Text(if(retrying)"正在更新" else "重新更新")}
        }
    }
}
@Composable internal fun HistorySkeleton(){
    val transition=rememberInfiniteTransition(label="historySkeleton")
    val pulse by transition.animateFloat(initialValue=0.09f,targetValue=0.18f,animationSpec=infiniteRepeatable(tween(1100,easing=FastOutSlowInEasing),RepeatMode.Reverse),label="historySkeletonPulse")
    Column(Modifier.testTag("historySkeleton").fillMaxWidth().padding(vertical=12.dp),verticalArrangement=Arrangement.spacedBy(24.dp)){
        repeat(3){
            Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
                listOf(0.70f,0.85f,0.60f).forEach{fraction->
                    Box(Modifier.fillMaxWidth(fraction).height(12.dp).clip(RoundedCornerShape(6.dp)).background(Muted.copy(alpha=pulse)))
                }
            }
        }
    }
}
@Composable private fun SmallFloatingActionButton(onClick:()->Unit,modifier:Modifier,content:@Composable ()->Unit){
    val floating=LocalNativeGlassMode.current.floatingChrome
    NativeLiquidSurface(modifier.size(48.dp).clip(CircleShape).clickable(onClick=onClick),shape=CircleShape,
        color=MaterialTheme.colors.surface,border=if(floating)null else BorderStroke(1.dp,Ink.copy(alpha=.12f)),
        kind=NativeGlassKind.PANEL){
        CompositionLocalProvider(LocalContentColor provides Ink){Box(contentAlignment=Alignment.Center){content()}}
    }
}
@Composable private fun NativeCompletedTurnRow(vm:NativeViewModel,block:NativeBlock,onRead:()->Unit){
    // A completed turn folds its plan into this same top-level block. Rendering
    // only the header here dropped the card from the main chat: the card must
    // sit above the process toggle and stay visible whether the group is
    // collapsed or expanded, without a second copy inside the children.
    Column(Modifier.fillMaxWidth()){
        NativeChecklistSection(vm,block,onRead)
        NativeCompletedTurnHeader(vm,block,onRead)
    }
}
/**
 * The turn's card, wherever the turn's block currently renders. Expansion is
 * stored in the view model under the conversation and turn scope rather than in
 * the lazy row: finishing a turn renames the row key ("completed:…"), and the
 * same card moves from a message row into the completed-turn header row.
 */
@Composable internal fun NativeChecklistSection(vm:NativeViewModel,block:NativeBlock,onRead:()->Unit={}){
    if(block.checklist.isEmpty())return
    var expanded by vm.timelineDisclosure(block.event.threadId,"checklist",block.checklistTurn.ifBlank{block.key})
    // Anchor before flipping: the card grows inside this lazy item, and unlike
    // the process header it previously never stopped tail following.
    NativeChecklistCard(block.checklist,expanded,onToggle={onRead();expanded=!expanded})
}
@Composable internal fun NativeCompletedTurnHeader(vm:NativeViewModel,block:NativeBlock,onRead:()->Unit){
    // Completed turns collapse their process by default for every harness,
    // ZCode included. Force-opening it dumped long-running tool runs into the
    // transcript, which is exactly what the process header exists to avoid.
    var expanded by vm.timelineTurnDisclosure(block.event.threadId,block.key,block.children.map{it.key})
    val title=block.event.title.ifBlank{"处理过程"}
    val modifier=Modifier.testTag("processToggle:${block.key}").semantics{contentDescription=if(expanded)"收起详情" else "展开详情"}
    NativeProcessHeader(title,expanded,{onRead();expanded=!expanded},modifier,block.endedAt)
}
