package com.localcodex.control

private object TimelineTypes {
    // workflow.progress is ZCode's dynamic-workflow stream. It carries the same
    // title/text/itemId fields as a tool activity, so it joins the activity rows
    // instead of needing a separate renderer.
    val signature=setOf("user.message","message.delta","reasoning.summary","tool.started","tool.output","tool.completed","plan.updated","file.changed","diff.updated","workflow.progress","subagent.started","subagent.completed","model.changed")
    val text=setOf("message.delta","reasoning.summary")
    val compactionBoundary=setOf("context.compaction","turn.completed")
    val activityIndicator=setOf("user.message","message.delta","reasoning.summary","plan.updated","tool.started","tool.output","tool.completed","file.changed","diff.updated","context.compaction","turn.completed","error","approval.requested","workflow.progress","subagent.started")
    val idleIndicator=setOf("tool.completed","turn.completed","error","approval.requested","subagent.completed")
    val turnBoundary=setOf("turn.started","turn.completed")
    val compactionState=turnBoundary+"context.compaction"
    val retryBoundary=setOf("user.message","turn.started")
    val summaryBoundary=setOf("user.message","turn.started","context.compaction")
    val activity=setOf("tool.started","tool.output","tool.completed","reasoning.summary","file.changed","diff.updated","plan.updated","workflow.progress","subagent.started","subagent.completed")
    val mergeable=setOf("message.delta","reasoning.summary","tool.output")
    val visible=setOf("user.message","message.delta","reasoning.summary","context.compaction","plan.updated","tool.started","tool.output","tool.completed","approval.requested","file.changed","diff.updated","error","warning","workflow.progress","subagent.started","subagent.completed","model.changed","queue.updated","thinking.level")
    val outsideCompletedProcess=setOf("error","warning","model.changed","thinking.level","queue.updated","approval.requested")
    val resolvedApprovalStatus=setOf("accepted","declined","answered","resolved","expired")
    val failedStatus=setOf("interrupted","failed","error")
}

// The bound applies to complete exchanges, never to part of a long active reply.
internal fun retainNativeConversationEvents(events:List<ChatEvent>,limit:Int=5000):List<ChatEvent>{
    if(events.size<=limit)return events
    var start=events.size-limit
    while(start>0&&events[start].type!="user.message")start--
    if(start>0)return events.drop(start)
    val hardCap=(limit*2).coerceAtLeast(limit+1)
    if(events.size<=hardCap)return events
    val target=events.size-limit
    val keepHead=if(events.first().type=="user.message")1 else 0
    val dropEnd=(keepHead+target).coerceAtMost(events.size)
    return if(dropEnd<=keepHead)events else events.take(keepHead)+events.drop(dropEnd)
}

data class NativeBlock(val key:String, val event:ChatEvent, val activities:List<ChatEvent> = emptyList(),val boundary:Boolean=false,val children:List<NativeBlock> = emptyList(),val copyable:Boolean=false,val retryPrompt:ChatEvent?=null,val endedAt:String="",val retryFailure:Boolean=false,val replyScope:String="",val copyText:String="",val checklist:List<ProcessStep> = emptyList(),val checklistTurn:String="")
// A streaming delta rebuilds the whole list, but only the rows whose content moved
// changed. Handing back the previous row object for an unchanged row keeps
// LazyColumn keys and per-row caches (activity details, markdown) warm instead of
// re-deriving every visible row on each delta.
//
// Adapted from T3 Code (apps/web/src/components/chat/MessagesTimeline.logic.ts,
// computeStableMessagesTimelineRows)
// Copyright (c) 2026 T3 Tools Inc. - MIT License
internal class NativeRowStability<T>(private val keyOf:(T)->String){
    private var source:List<T>?=null
    private var byKey:Map<String,T>?=null
    private var rows:List<T>?=null
    fun stabilize(next:List<T>):List<T>{
        if(source===next)return rows?:next
        source=next
        val previous=byKey
        val previousRows=rows
        if(previous==null||previousRows==null){
            val index=HashMap<String,T>(next.size*2)
            next.forEach{index[keyOf(it)]=it}
            byKey=index;rows=next
            return next
        }
        var changed=previousRows.size!=next.size
        val stable=ArrayList<T>(next.size)
        val updated=HashMap<String,T>(next.size*2)
        next.forEachIndexed{index,row->
            val key=keyOf(row)
            val kept=previous[key]
            val value=if(kept!=null&&(kept===row||kept==row))kept else row
            updated[key]=value
            stable.add(value)
            if(!changed&&previousRows[index]!==value)changed=true
        }
        byKey=updated
        if(changed)rows=stable
        return if(changed)stable else previousRows
    }
}
private data class NativeEventSignature(val type:String,val text:String,val title:String,val detail:String,val status:String,val images:List<NativeImage>,val uploads:List<NativeUploadedFile>,val attachments:List<NativeAttachment>)
private fun nativeEventSignature(event:ChatEvent):NativeEventSignature?{
    if(event.type !in TimelineTypes.signature)return null
    if(event.text.isBlank()&&event.title.isBlank()&&event.detail.isBlank()&&event.images.isEmpty()&&event.uploads.isEmpty()&&event.attachments.isEmpty())return null
    return NativeEventSignature(event.type,event.text,event.title,event.detail,event.status,event.images,event.uploads,event.attachments)
}
private fun isNativeHistory(event:ChatEvent)=EventIdSemantics.isHistory(event.eventId)
// A live event gets a new eventId when the Codex transcript replaces it. Reuse
// its row key only for an unambiguous match; eventId stays intact for APIs.
internal fun preserveNativeEventKeys(previous:List<ChatEvent>,incoming:List<ChatEvent>):List<ChatEvent>{
    // Polling can return new objects with identical values. Keep the active
    // snapshot so its streaming buffer and lookup index remain warm.
    if(previous==incoming)return previous
    val live=previous.filter{it.eventId.isNotBlank()&&!isNativeHistory(it)}
    val oldById=previous.filter{it.displayKey.isNotBlank()}.associateBy{it.eventId}
    if(live.isEmpty()&&oldById.isEmpty())return incoming
    val unique=live.mapNotNull{event->nativeEventSignature(event)?.let{it to event}}.groupBy({it.first},{it.second}).filterValues{it.size==1}.mapValues{it.value.single()}
    val counts=mutableMapOf<NativeEventSignature,Int>()
    if(unique.isNotEmpty())incoming.forEach{event->if(isNativeHistory(event))nativeEventSignature(event)?.takeIf{it in unique}?.let{counts[it]=(counts[it]?:0)+1}}
    val incomingIds=incoming.map{it.eventId}.toSet()
    val identified=incoming.map{event->
        val known=oldById[event.eventId]
        if(known!=null){if(known.displayKey==event.displayKey)event else event.copy(displayKey=known.displayKey)}
        else if(isNativeHistory(event)){
            val signature=nativeEventSignature(event)
            val old=signature?.takeIf{counts[it]==1}?.let{unique[it]}
            if(old!=null&&old.eventId !in incomingIds){
                val key=old.displayKey.ifBlank{old.itemId.let{EventIdSemantics.scopedItem(old)}?.let{"${old.type}:item:$it"}?:old.eventId}
                event.copy(displayKey=key)
            }else event
        }else event
    }
    return if(identified==previous)previous else identified
}
// A bounded server window may advance while the user reads earlier loaded messages.
// Retain only the prefix before the first shared ID; the server remains authoritative
// for overlapping events (including edits to a streaming response).
internal fun retainNativeHistoryPrefix(previous:List<ChatEvent>,next:List<ChatEvent>):List<ChatEvent>{
    val positions=previous.mapIndexedNotNull{index,event->event.eventId.takeIf{it.isNotBlank()}?.let{it to index}}.toMap()
    val firstShared=next.firstNotNullOfOrNull{positions[it.eventId]}?:return next
    if(firstShared==0)return next
    val incomingIds=next.map{it.eventId}.toSet()
    return previous.take(firstShared).filter{it.eventId.isNotBlank()&&it.eventId !in incomingIds}+next
}
// Reconcile history with everything already displayed, not only notifications
// received after the request began. A delayed poll must not roll back a reply.
internal fun reconcileNativeHistory(previous:List<ChatEvent>,incoming:List<ChatEvent>,hasMore:Boolean,retainLive:Boolean=true):List<ChatEvent>{
    // Read-only cloud snapshots have versioned IDs, not live deltas. Their new
    // snapshot replaces the old one; otherwise each version would be appended.
    if(!retainLive)return if(hasMore)retainNativeHistoryPrefix(previous,incoming) else incoming
    val identified=preserveNativeCompactionKeys(previous,incoming)
    // An unchanged poll needs no insertion anchors, signatures or text assembly.
    if(identified==previous)return previous
    val textTypes=TimelineTypes.text
    fun item(event:ChatEvent)=EventIdSemantics.scopedItem(event)?.let{event.type to it}
    fun assembleText(events:List<ChatEvent>):String=buildString{
        events.forEach{event->
            if((event.textComplete||event.textSnapshot)&&event.text.isNotEmpty())setLength(0)
            append(event.text)
        }
    }
    val snapshots=identified.filter{it.type in textTypes&&isNativeHistory(it)&&item(it)!=null}.associateBy{item(it)!!}
    val partialItems=snapshots.filterValues{!it.textComplete||it.detailsDeferred}.keys
    val next=if(partialItems.isEmpty())identified else {
        val oldText=previous.filter{it.type in textTypes&&item(it) in partialItems}.groupBy{item(it)!!}
            .mapValues{(_,events)->assembleText(events)}
        val incomingText=identified.filter{it.type in textTypes&&item(it) in partialItems}.groupBy{item(it)!!}
            .mapValues{(_,events)->assembleText(events)}
        val expanded=partialItems.filter{key->
            val old=oldText[key].orEmpty();val text=incomingText[key].orEmpty()
            val deferred=snapshots[key]?.detailsDeferred==true
            old.length>text.length&&(old.startsWith(text)||(deferred&&text.isEmpty()))
        }.toSet()
        if(expanded.isEmpty())identified else identified.map{event->
            val key=item(event)
            if(key in expanded){
                // Fold the known full text once, retaining incoming delta IDs
                // so a late WebSocket delivery cannot append them again.
                val isSnapshot=event.eventId==snapshots[key]?.eventId
                event.copy(
                    text=if(isSnapshot)oldText[key].orEmpty() else "",
                    detailsDeferred=if(isSnapshot)false else event.detailsDeferred
                )
            }else event
        }
    }
    val ids=next.map{it.eventId}.filter{it.isNotBlank()}.toSet()
    val submitted=next.filter{it.type=="user.message"&&it.requestId.isNotBlank()}.map{it.requestId}.toSet()
    val rawItems=next.filter{!isNativeHistory(it)}.mapNotNull{item(it)}.toSet()
    // 网关 /events 会把连续的流式 delta/reasoning 碎片折叠成首条事件并保留其 eventId；
    // 在此标记已被折叠吸纳的后续碎片 ID，防止重整历史时把缺少首片的内容又补插回原文后面。
    val transientStreamTypes=setOf("usage.updated","ext.status","ext.widget","ext.editor","codex.status","warning","thread.settings.updated","queue.updated","thinking.level","model.changed","connected")
    fun streamKey(e:ChatEvent)=listOf(e.type,e.threadId,e.turnId,e.itemId,e.phase)
    // The runtime subagent receipt is live-only (never persisted to history), and
    // its history twin arrives as a differently-shaped wake copy. It must survive
    // history reconciliation below; the timeline's own receipt merge (targets,
    // status, result, turn, time) collapses the two copies into one card, so
    // retaining the live copy cannot duplicate the finished state.
    fun isSubagentReceiptEvent(e:ChatEvent)=isNativeSubagentReceipt(e)||isInternalSubagentNotification(e)
    fun sameStream(a:ChatEvent,b:ChatEvent)=a.type==b.type&&a.threadId==b.threadId&&
        a.itemId.isNotBlank()&&a.itemId==b.itemId&&a.turnId==b.turnId&&a.phase==b.phase
    val nextStreamCounts=next.filter{it.type in textTypes&&!isNativeHistory(it)&&it.itemId.isNotBlank()}
        .groupingBy{streamKey(it)}.eachCount()
    val coalescedCoveredIds=buildSet{
        val prevIndexById=HashMap<String,Int>(previous.size)
        previous.forEachIndexed{index,event->if(event.eventId.isNotBlank())prevIndexById.putIfAbsent(event.eventId,index)}
        val prevByStream=previous.withIndex()
            .filter{(_,event)->event.type in textTypes&&!isNativeHistory(event)&&event.itemId.isNotBlank()&&event.eventId.isNotBlank()}
            .groupBy{streamKey(it.value)}
        for(mergedEvent in next){
            if(mergedEvent.type !in textTypes||isNativeHistory(mergedEvent)||mergedEvent.eventId.isBlank()||mergedEvent.itemId.isBlank())continue
            val startIdx=prevIndexById[mergedEvent.eventId]
            if(startIdx!=null){
                val head=previous[startIdx]
                if(!sameStream(head,mergedEvent))continue
                var streamHasSnapshot=false
                for(k in (startIdx+1) until previous.size){
                    val curr=previous[k]
                    if(sameStream(curr,mergedEvent)){if(curr.textComplete||curr.textSnapshot){streamHasSnapshot=true;break}}
                    else if(curr.type !in transientStreamTypes)break
                }
                if(mergedEvent.detailsDeferred&&mergedEvent.text.isEmpty()){
                    val boundAt=mergedEvent.updatedAt.ifBlank{mergedEvent.createdAt}
                    if(boundAt.isNotBlank()){
                        for(k in (startIdx+1) until previous.size){
                            val curr=previous[k]
                            if(!sameStream(curr,mergedEvent)){if(curr.type in transientStreamTypes)continue;break}
                            if(curr.createdAt.isNotBlank()&&curr.createdAt<=boundAt&&curr.eventId.isNotBlank())add(curr.eventId)
                            else break
                        }
                    }
                    continue
                }
                var prefixCut=0
                var exactCut=0
                var timedTailCut=0
                var sawSnapshot=head.textComplete||head.textSnapshot
                val sb=StringBuilder(head.text)
                val tail=StringBuilder()
                val candidateIds=mutableListOf<String>()
                for(k in (startIdx+1) until previous.size){
                    val curr=previous[k]
                    if(!sameStream(curr,mergedEvent)){
                        if(curr.type in transientStreamTypes)continue
                        break
                    }
                    if(sb.length>=mergedEvent.text.length&&sb.toString()==mergedEvent.text&&!streamHasSnapshot){
                        if(mergedEvent.updatedAt.isNotBlank()&&curr.createdAt.isNotBlank()&&curr.createdAt<=mergedEvent.updatedAt){
                            if(curr.textComplete||curr.textSnapshot){tail.setLength(0);tail.append(curr.text)} else tail.append(curr.text)
                            candidateIds.add(curr.eventId)
                            val tailStr=tail.toString()
                            if(tailStr.isNotEmpty()&&(mergedEvent.text.endsWith(tailStr)||mergedEvent.text.contains(tailStr))){
                                timedTailCut=candidateIds.size
                                continue
                            }
                        }
                        break
                    }
                    if(curr.textComplete||curr.textSnapshot){
                        sawSnapshot=true
                        sb.setLength(0);sb.append(curr.text)
                    }else{
                        sb.append(curr.text)
                    }
                    candidateIds.add(curr.eventId)
                    val curStr=sb.toString()
                    if(curStr==mergedEvent.text)exactCut=candidateIds.size
                    if(!sawSnapshot&&mergedEvent.text.startsWith(curStr)&&sb.length>head.text.length){
                        prefixCut=candidateIds.size
                    }else if(!sawSnapshot&&!streamHasSnapshot){
                        break
                    }
                }
                val coveredCount=maxOf(if(exactCut>0)exactCut else prefixCut,timedTailCut)
                for(i in 0 until coveredCount){
                    val id=candidateIds[i]
                    if(id.isNotBlank())add(id)
                }
            }else if(nextStreamCounts[streamKey(mergedEvent)]==1){
                // 客户端错过首片（中途切入或断线重连后才收到后续碎片）时，按同流连续文本或折叠区间上界吸收已被合并的碎片
                val streamEntries=prevByStream[streamKey(mergedEvent)].orEmpty().filter{it.value.eventId !in ids}
                if(streamEntries.isEmpty())continue
                var coverCount=0
                var sawSnapshot=false
                val sb=StringBuilder()
                val candidateIds=mutableListOf<String>()
                var prevIdx=-1
                for((idx,curr) in streamEntries){
                    if(prevIdx>=0){
                        var blocked=false
                        for(between in (prevIdx+1) until idx){
                            if(previous[between].type !in transientStreamTypes){blocked=true;break}
                        }
                        if(blocked)break
                    }
                    prevIdx=idx
                    if(curr.textComplete||curr.textSnapshot){
                        sawSnapshot=true
                        sb.setLength(0);sb.append(curr.text)
                    }else{
                        sb.append(curr.text)
                    }
                    candidateIds.add(curr.eventId)
                    val curStr=sb.toString()
                    val timed=mergedEvent.updatedAt.isNotBlank()&&curr.createdAt.isNotBlank()&&curr.createdAt<=mergedEvent.updatedAt
                    if(curStr.isNotEmpty()&&(mergedEvent.text==curStr||mergedEvent.text.endsWith(curStr)||(timed&&mergedEvent.text.contains(curStr)))){
                        coverCount=candidateIds.size
                    }else if(!sawSnapshot&&!mergedEvent.text.contains(curStr)){
                        break
                    }
                }
                for(i in 0 until coverCount)add(candidateIds[i])
            }
        }
    }
    val compactedItems=next.filter{it.type=="context.compaction"&&it.status!="running"}.mapNotNull{item(it)}.toSet()
    val completedTurnIds=next.filter{it.type=="turn.completed"&&it.turnId.isNotBlank()}.map{it.turnId}.toSet()
    val historyCutoffs=next.filter{isNativeHistory(it)&&(it.createdAt.isNotBlank()||it.updatedAt.isNotBlank())}.groupBy{it.type}.mapValues{(_,events)->events.maxOf{maxOf(it.createdAt,it.updatedAt)}}
    val savedSignatures=next.filter(::isNativeHistory).mapNotNull{nativeEventSignature(it)}.groupingBy{it}.eachCount()
    val savedSignatureTurns=next.filter(::isNativeHistory).mapNotNull{event->nativeEventSignature(event)?.let{it to event.turnId}}.toMap()
    val previousSignatures=previous.mapNotNull{nativeEventSignature(it)}.groupingBy{it}.eachCount()
    // ZCode streams under a gateway/message ID but persists under a native part
    // ID, with the part's creation time preceding all of its streamed deltas.
    // Match complete replies one-to-one within their turn before the timestamp
    // fallback, which would otherwise retain the same reply a second time.
    val zcodeHistoryContentTurns=next.filter{it.turnId.isNotBlank()&&(it.eventId.startsWith("zcode-history:")&&it.type in setOf("message.delta","reasoning.summary")||it.activityGroupId.isNotBlank())}
        .map{it.threadId to it.turnId}.toSet()
    val zcodeCompletedTurns=next.filter{it.type=="turn.completed"&&it.turnId.isNotBlank()&&it.eventId.startsWith("zcode-history:")}
        .map{it.threadId to it.turnId}.filter{it in zcodeHistoryContentTurns}.toSet()
    val zcodeSnapshots=next.filter{it.type=="message.delta"&&it.textComplete&&it.turnId.isNotBlank()&&it.eventId.startsWith("zcode-history:")}
    val replacedZcodeIds=if(zcodeSnapshots.isEmpty())emptySet() else {
        val snapshotCounts=zcodeSnapshots.groupingBy{Triple(it.threadId,it.turnId,it.text)}.eachCount()
        val snapshotsByTurn=zcodeSnapshots.groupBy{it.threadId to it.turnId}
        val streams=previous.filter{it.type=="message.delta"&&!isNativeHistory(it)&&it.itemId.isNotBlank()&&it.turnId.isNotBlank()}
            .groupBy{Triple(it.threadId,it.turnId,it.itemId)}
        val exact=streams.map{(key,events)->
            val text=StringBuilder()
            events.forEach{event->if(event.textComplete||event.textSnapshot)text.setLength(0);text.append(event.text)}
            Triple(key.first,key.second,text.toString()) to events
        }.groupBy{it.first}
            .filter{(key,groups)->snapshotCounts[key]==1&&groups.size==1}.values
            .flatMap{it.single().second}.map{it.eventId}.toMutableSet()
        // When a live stream group in a turn matches a single native zcode-history
        // snapshot unambiguously by exact text or partial prefix, the native snapshot
        // already covers it (even when a turn has multiple tool-separated replies).
        val snapHitCount=mutableMapOf<ChatEvent,Int>()
        val streamHits=mutableListOf<Pair<List<ChatEvent>,ChatEvent>>()
        streams.forEach{(key,events)->
            val snaps=snapshotsByTurn[key.first to key.second].orEmpty()
            if(snaps.isEmpty())return@forEach
            val assembled=StringBuilder()
            events.forEach{event->if(event.textComplete||event.textSnapshot)assembled.setLength(0);assembled.append(event.text)}
            val chunk=assembled.toString()
            if(chunk.isEmpty())return@forEach
            val matchingSnaps=snaps.filter{it.text==chunk||it.text.startsWith(chunk)}
            if(matchingSnaps.size==1){
                val snap=matchingSnaps.single()
                snapHitCount[snap]=(snapHitCount[snap]?:0)+1
                streamHits.add(events to snap)
            }
        }
        streamHits.forEach{(events,snap)->
            if(snapHitCount[snap]==1)events.forEach{exact.add(it.eventId)}
        }
        exact
    }
    val positions=next.mapIndexed{index,event->event.eventId to index}.toMap()
    val requestPositions=next.mapIndexedNotNull{index,event->event.requestId.takeIf{event.type=="user.message"&&it.isNotBlank()}?.let{it to index}}
        .groupBy({it.first},{it.second}).filterValues{it.size==1}.mapValues{it.value.single()}
    val itemPositions=next.mapIndexedNotNull{index,event->item(event)?.let{it to index}}
        .groupBy({it.first},{it.second}).filterValues{it.size==1}.mapValues{it.value.single()}
    val turnPositions=next.mapIndexedNotNull{index,event->
        event.turnId.takeIf{it.isNotBlank()&&(event.type=="turn.started"||event.type=="turn.completed")}?.let{(event.type to it) to index}
    }.groupBy({it.first},{it.second}).filterValues{it.size==1}.mapValues{it.value.single()}
    // 用 next 中相邻非内部 user.message 边界定位每个 compact 组的真实覆盖区间，
    // 绝不使用全局最大时间戳，避免误删历史分页前缀或其他轮次的合法活动。
    data class CompactSpan(val minPos:Int,val maxPos:Int,val firstId:String,val lastId:String,val startAt:String,val endAt:String)
    val nextUsers=mutableListOf<Pair<Int,ChatEvent>>()
    val bucketMinPos=IntArray(next.size+1)
    var currentMinPos=0
    next.forEachIndexed{index,event->
        bucketMinPos[index]=currentMinPos
        if(event.type=="user.message"&&!isInternalSubagentNotification(event)){
            nextUsers.add(index to event)
            currentMinPos=index+1
        }
    }
    bucketMinPos[next.size]=currentMinPos
    val spansByMinPos=mutableMapOf<Int,MutableList<CompactSpan>>()
    var uCursor=0
    next.forEachIndexed{index,event->
        if(event.activityGroupId.isBlank())return@forEachIndexed
        while(uCursor<nextUsers.size&&nextUsers[uCursor].first<index)uCursor++
        val nextUserPos=if(uCursor<nextUsers.size)nextUsers[uCursor].first else next.size
        val minPos=bucketMinPos[index]
        val firstId=event.activityGroupId.substringBefore('|').ifBlank{event.eventId}
        val lastId=event.activityGroupId.substringAfter('|',"")
        val startAt=event.createdAt
        var endAt=event.updatedAt.takeIf{startAt.isNotBlank()&&it>=startAt}.orEmpty()
        if(endAt.isBlank()&&startAt.isNotBlank()){
            // 兼容老 server 无 updatedAt：仅在同一轮内看到后续终结或下一条 user.message 时才收口上界。
            var tailAt=startAt
            var closed=false
            for(j in (index+1) until nextUserPos){
                val follow=next[j]
                if(follow.createdAt.isNotBlank()&&follow.createdAt>tailAt)tailAt=follow.createdAt
                if(follow.type=="turn.completed"){closed=true;break}
            }
            if(!closed&&nextUserPos<next.size)closed=true
            if(closed)endAt=tailAt
        }
        spansByMinPos.getOrPut(minPos){mutableListOf()}.add(CompactSpan(minPos,nextUserPos,firstId,lastId,startAt,endAt))
    }
    val prevIds=previous.mapNotNull{it.eventId.takeIf{id->id.isNotBlank()}}.toSet()
    val firstSharedNext=next.firstOrNull{it.eventId.isNotBlank()&&it.eventId in prevIds}?.eventId
    val firstSharedPrevIdx=if(firstSharedNext!=null)previous.indexOfFirst{it.eventId==firstSharedNext} else -1
    val missingCandidates=previous.mapIndexedNotNull{idx,event->
        val signature=nativeEventSignature(event)
        val keep=event.eventId.isNotBlank()&&event.eventId !in ids&&event.eventId !in coalescedCoveredIds&&event.eventId !in replacedZcodeIds&&!isNativeHistory(event)&&
            !(event.type=="user.message"&&event.requestId.isNotBlank()&&event.requestId in submitted)&&
            !(event.type=="turn.completed"&&event.turnId.isNotBlank()&&event.turnId in completedTurnIds)&&
            !(event.type in setOf("message.delta","reasoning.summary")&&event.turnId.isNotBlank()&&(event.threadId to event.turnId) in zcodeCompletedTurns)&&
            item(event) !in snapshots&&
            !(event.type=="context.compaction"&&item(event) in compactedItems)&&
            !(signature!=null&&savedSignatures[signature]==1&&previousSignatures[signature]==1&&
                (event.turnId.isBlank()||savedSignatureTurns[signature].isNullOrBlank()||savedSignatureTurns[signature]==event.turnId))&&
            (item(event) in rawItems||isSubagentReceiptEvent(event)||event.createdAt.isBlank()||event.createdAt>(historyCutoffs[event.type]?:""))
        if(keep)idx else null
    }.toSet()
    val missing=mutableSetOf<String>()
    val before=mutableMapOf<Int,MutableList<ChatEvent>>()
    var anchor=next.size
    for(idx in previous.indices.reversed()){
        val event=previous[idx]
        val isCandidate=idx in missingCandidates
        val position=positions[event.eventId]?:requestPositions[event.requestId].takeIf{event.type=="user.message"}?:
            itemPositions[item(event)].takeIf{!isCandidate&&event.eventId !in coalescedCoveredIds}?:
            turnPositions[event.type to event.turnId].takeIf{event.turnId.isNotBlank()&&(event.type=="turn.started"||event.type=="turn.completed")}
        position?.let{anchor=it}
        if(isCandidate){
            var insertAt=anchor
            // A receipt may have been the live tail. The next history poll can
            // already contain later tools or the final answer, but no receipt.
            if(isSubagentReceiptEvent(event)&&event.createdAt.isNotBlank()){
                while(insertAt>0){
                    val prior=next[insertAt-1]
                    if(prior.createdAt.isBlank()||prior.createdAt<=event.createdAt)break
                    insertAt--
                }
            }
            if(event.type!="user.message"&&event.createdAt.isNotBlank()){
                val newerUser=nextUsers.firstOrNull{(uIdx,user)->
                    uIdx<insertAt&&user.createdAt.isNotBlank()&&user.createdAt>event.createdAt
                }
                if(newerUser!=null)insertAt=newerUser.first
            }
            val inPrefix=hasMore&&firstSharedPrevIdx>0&&idx<firstSharedPrevIdx
            val localSpans=if(!inPrefix&&event.type in TimelineTypes.activity)spansByMinPos[bucketMinPos[insertAt]] else null
            val covered=!isSubagentReceiptEvent(event)&&localSpans?.any{span->
                insertAt in span.minPos..span.maxPos&&(
                    event.eventId==span.firstId||
                    (span.lastId.isNotBlank()&&event.eventId==span.lastId)||
                    (span.startAt.isNotBlank()&&span.endAt.isNotBlank()&&event.createdAt.isNotBlank()&&
                        event.createdAt>=span.startAt&&event.createdAt<=span.endAt)
                )
            }==true
            if(!covered){
                missing.add(event.eventId)
                before.getOrPut(insertAt){mutableListOf()}.add(event)
            }
        }
    }
    val merged=buildList{
        next.forEachIndexed{index,event->before[index]?.asReversed()?.let{addAll(it)};add(event)}
        before[next.size]?.asReversed()?.let{addAll(it)}
    }
    return retainNativeCompaction(previous,if(hasMore)retainNativeHistoryPrefix(previous,merged) else merged)
}
// History snapshots can lag live notifications. Keep a started compaction until
// its terminal notification (or turn termination), even across polling refreshes.
internal fun retainNativeCompaction(previous:List<ChatEvent>,next:List<ChatEvent>):List<ChatEvent>{
    val active=previous.lastOrNull{it.type in TimelineTypes.compactionBoundary}?.takeIf{it.type=="context.compaction"&&it.status=="running"}?:return next
    if(next.any{it.eventId.isNotBlank()&&it.eventId==active.eventId})return next
    val known=previous.map{it.eventId}.filter{it.isNotBlank()}.toSet()
    if(next.any{it.type in TimelineTypes.compactionBoundary&&it.eventId !in known&&(it.createdAt.isBlank()||active.createdAt.isBlank()||it.createdAt>=active.createdAt)})return next
    val position=next.indexOfFirst{it.createdAt.isNotBlank()&&active.createdAt.isNotBlank()&&it.createdAt>active.createdAt}.let{if(it<0)next.size else it}
    return next.toMutableList().apply{add(position,active)}
}
internal fun nativeActivityRunning(activities:List<ChatEvent>,events:List<ChatEvent>,running:Boolean):Boolean {
    if(!running)return false
    val latest=events.lastOrNull{it.type in TimelineTypes.activityIndicator}?:return false
    if(latest.type in TimelineTypes.idleIndicator)return false
    // A settled workflow carries its terminal status; in-flight node states do
    // not, so only the terminal record stops the indicator.
    if(latest.type=="workflow.progress"&&latest.status.isNotBlank())return false
    if(latest in activities)return true
    if(latest.type!="reasoning.summary")return false
    // Adjacent reasoning deltas are merged for display, retaining the first event ID.
    // Only a merged row backed by the trailing delta run is still live, so match
    // against that run instead of walking the whole conversation per activity.
    if(activities.none{it.type=="reasoning.summary"&&it.itemId.isNotBlank()&&it.itemId==latest.itemId})return false
    val liveIds=hashSetOf<String>()
    latest.eventId.takeIf{it.isNotBlank()}?.let(liveIds::add)
    var cursor=events.size-1
    while(cursor>0&&events[cursor]!==latest)cursor--
    while(cursor>0){
        val previous=events[cursor-1]
        if(previous.type!=latest.type||previous.itemId!=latest.itemId)break
        cursor--
        previous.eventId.takeIf{it.isNotBlank()}?.let(liveIds::add)
    }
    return activities.any{entry->entry.type=="reasoning.summary"&&entry.itemId==latest.itemId&&
        entry.eventId.isNotBlank()&&entry.eventId in liveIds}
}
// A rollout marker is written during a live compaction, but lacks its item ID.
// Match only a unique marker within that item's lifecycle; no proximity window
// can safely identify two actual compactions that happen close together.
private val compactionCitation=Regex("<oai-mem-citation>[\\s\\S]*?(?:</oai-mem-citation>|$)")
private fun canonicalNativeCompactionText(text:String)=text.replace(compactionCitation,"").replace("\r\n","\n").trim()
private fun preserveNativeCompactionKeys(previous:List<ChatEvent>,incoming:List<ChatEvent>):List<ChatEvent>{
    fun realItem(event:ChatEvent)=EventIdSemantics.scopedItem(event)
    val markers=mutableListOf<Int>()
    incoming.forEachIndexed{index,event->
        if(event.type=="context.compaction"&&EventIdSemantics.isHistory(event.eventId)&&realItem(event)==null&&event.status!="running")markers.add(index)
    }
    if(markers.isEmpty())return incoming
    val all=previous+incoming
    val groups=all.filter{it.type=="context.compaction"&&realItem(it)!=null}.groupBy{it.threadId to realItem(it)!!}
    if(groups.isEmpty())return incoming
    val times=mutableMapOf<String,Long?>()
    fun time(event:ChatEvent):Long?{
        val text=event.createdAt
        if(text in times)return times[text]
        return runCatching{java.time.Instant.parse(text).toEpochMilli()}.getOrNull().also{times[text]=it}
    }
    val boundaries=all.filter{it.type in TimelineTypes.turnBoundary||it.type=="context.compaction"&&it.status=="running"}.groupBy{it.threadId}
    data class Window(val start:Long?,val finish:Long?=null,val boundary:Long?=null)
    val windows=mutableMapOf<Pair<String,String>,Window>()
    fun window(key:Pair<String,String>,rows:List<ChatEvent>)=windows.getOrPut(key){
        val start=rows.filter{it.status=="running"}.mapNotNull(::time).minOrNull()
        if(start==null)Window(null) else Window(start,
            rows.filter{it.status!="running"}.mapNotNull(::time).maxOrNull(),
            boundaries[key.first].orEmpty().filter{it.type in TimelineTypes.turnBoundary||realItem(it)!=key.second}.mapNotNull(::time).filter{it>start}.minOrNull())
    }
    val matches=mutableMapOf<Int,Pair<String,String>>()
    val summaries=mutableMapOf<ChatEvent,String>()
    fun summary(event:ChatEvent)=summaries.getOrPut(event){canonicalNativeCompactionText(event.text)}
    markers.forEach{index->
        val event=incoming[index]
        val at=time(event)?:return@forEach
        val candidates=groups.filter{(key,rows)->
            if(key.first!=event.threadId||event.turnId.isNotBlank()&&rows.any{it.turnId.isNotBlank()&&it.turnId!=event.turnId})return@filter false
            if(rows.any{sameNativeCompaction(it,event)})return@filter true
            // A reconnect can see only item/completed. Its full summary still
            // identifies a unique rollout marker without needing item/started.
            if(summary(event).isNotEmpty()&&rows.any{row->row.status!="running"&&summary(row)==summary(event)&&time(row)?.let{done->
                boundaries[event.threadId].orEmpty().none{boundary->
                    (boundary.type!="context.compaction"||realItem(boundary)!=key.second)&&
                        time(boundary)?.let{it>minOf(at,done)&&it<=maxOf(at,done)}==true
                }
            }==true})return@filter true
            val bounds=window(key,rows)
            val start=bounds.start?:return@filter false
            at>=start&&(bounds.finish==null||at<=bounds.finish)&&(bounds.boundary==null||at<bounds.boundary)
        }.keys
        if(candidates.size==1)matches[index]=candidates.single()
    }
    val counts=matches.values.groupingBy{it}.eachCount()
    return incoming.mapIndexed{index,event->
        val key=matches[index]?.takeIf{counts[it]==1}?:return@mapIndexed event
        val rows=groups.getValue(key)
        val prior=rows.first()
        // The transcript can write an empty marker before item/completed arrives.
        // Keep the live phase; a saved summary or terminal notification ends it.
        val pendingMarker=event.eventId.startsWith("history:")&&event.text.isBlank()&&event.detail.isBlank()&&rows.any{it.status=="running"}&&
            rows.none{!EventIdSemantics.isHistory(it.eventId)&&it.status!="running"}
        event.copy(itemId=key.second,status=if(pendingMarker)"running" else event.status,
            displayKey=prior.displayKey.ifBlank{"context.compaction:item:${key.second}"},turnId=event.turnId.ifBlank{rows.lastOrNull{it.turnId.isNotBlank()}?.turnId.orEmpty()})
    }
}
internal fun nativeCompactionRunning(events:List<ChatEvent>,threadId:String):Boolean{
    val phases=events.filter{it.threadId==threadId&&it.type in TimelineTypes.compactionState}
    if(phases.none{it.type=="context.compaction"})return false
    // Reconnection matching only needs compaction phases and turn boundaries.
    // Keep colliding IDs so duplicate suppression still sees the original order.
    val ids=phases.map{it.eventId}.filter{it.isNotBlank()}.toSet()
    val relevant=if(ids.isEmpty())phases else events.filter{
        it.threadId==threadId&&(it.type in TimelineTypes.compactionState||it.eventId in ids)
    }
    return nativeReconnectEvents(relevant).lastOrNull{it.type in TimelineTypes.compactionBoundary}
        ?.let{it.type=="context.compaction"&&it.status=="running"}==true
}
private fun sameNativeCompaction(left:ChatEvent,right:ChatEvent):Boolean {
    if(left.type!="context.compaction"||right.type!=left.type||left.threadId!=right.threadId)return false
    if(left.turnId.isNotBlank()&&right.turnId.isNotBlank()&&left.turnId!=right.turnId)return false
    if(left.eventId.isNotBlank()&&left.eventId==right.eventId)return true
    val a=EventIdSemantics.scopedItem(left)
    val b=EventIdSemantics.scopedItem(right)
    if(a!=null&&b!=null)return a==b
    // Rollout line IDs can change between cached and refreshed history. The
    // original timestamp identifies that record without merging later compactions.
    return left.createdAt.isNotBlank()&&left.createdAt==right.createdAt
}
// A history snapshot can arrive before the live start, or after the start
// has already been replaced by a completion without its summary.
private fun pairedCompactionReceipt(a:ChatEvent,b:ChatEvent):Boolean {
    if(a.type!="context.compaction"||b.type!=a.type||a.threadId!=b.threadId)return false
    if(a.turnId.isNotBlank()&&b.turnId.isNotBlank()&&a.turnId!=b.turnId)return false
    val (saved,live)=if(EventIdSemantics.isHistory(a.eventId))a to b else b to a
    if(EventIdSemantics.isHistory(live.eventId)||EventIdSemantics.scopedItem(saved)!=null)return false
    if(saved.eventId.startsWith("zcode-history:")&&live.itemId.startsWith("manual-compact:"))
        return saved.status=="running" || saved.status==live.status
    return saved.eventId.startsWith("history:")&&saved.status=="ok"&&live.status=="ok"&&
        saved.text.isNotBlank()&&live.text.isBlank()&&live.detail.isBlank()
}

internal fun nativeReconnectEvents(events:List<ChatEvent>):List<ChatEvent>{
    val result=mutableListOf<ChatEvent>()
    val compactions=mutableListOf<Int>()
    val ids=mutableSetOf<String>()
    var pending:Int?=null
    fun finish(title:String){pending?.let{i->result[i]=result[i].copy(title=title)};pending=null}
    fun detail(event:ChatEvent)=listOf(event.title,event.detail.ifBlank{event.text}).filter{it.isNotBlank()}.joinToString("\n")
    val identified=preserveNativeCompactionKeys(events,events)
    for((index,raw) in identified.withIndex()){
        // Older ZCode snapshots label every unfinished timeline part cancelled.
        val event=if(raw.type=="context.compaction"&&raw.eventId.startsWith("zcode-history:")&&
            raw.status=="cancelled"&&raw.title=="正在压缩上下文")raw.copy(status="running") else raw
        if(event.eventId.isNotBlank()&&!ids.add(event.eventId))continue
        if(event.type=="context.compaction"){
            val duplicate=compactions.asReversed().firstOrNull{sameNativeCompaction(result[it],event)}
                ?: result.lastIndex.takeIf{i->i>=0&&pairedCompactionReceipt(result[i],event)&&
                    (i==0||result[i-1].type!="context.compaction")&&
                    identified.getOrNull(index+1)?.let{next->next.type!="context.compaction"||
                        sameNativeCompaction(event,next)||sameNativeCompaction(result[i],next)}!=false}
            if(duplicate!=null){
                val previous=result[duplicate]
                if(previous.status=="running"||event.status!="running")result[duplicate]=event.copy(
                    displayKey=previous.displayKey.ifBlank{EventIdSemantics.scopedItem(previous)?.let{"${previous.type}:item:$it"}?:previous.eventId},
                    itemId=EventIdSemantics.scopedItem(event)?:previous.itemId,
                    text=event.text.ifBlank{previous.text},detail=event.detail.ifBlank{previous.detail},
                    turnId=event.turnId.ifBlank{previous.turnId})
                continue
            }
        }
        val retry=pending?.let{result[it]}
        if(retry!=null&&retry.turnId.isNotBlank()&&event.turnId.isNotBlank()&&retry.turnId!=event.turnId)finish("重试记录")
        if(event.type in TimelineTypes.retryBoundary)finish("重试记录")
        if(event.type=="error"&&event.willRetry){
            val index=pending
            if(index==null){pending=result.size;result.add(event.copy(title="正在重试",detail=detail(event)))}
            else {
                result[index]=result[index].copy(detail=result[index].detail+"\n\n"+detail(event))
            }
            continue
        }
        // Tool output may belong to a command started before the disconnect.
        // New model output or a successful turn proves that generation resumed.
        if(event.type in TimelineTypes.text&&event.text.isNotBlank())finish("执行已恢复")
        if(event.type=="error"&&!event.willRetry)finish("重试未成功")
        if(event.type=="turn.completed")finish(when(event.status){"completed","ok","success"->"执行已恢复";"interrupted","stopped"->"重试已停止";"failed","error"->"重试未成功";else->"重试记录"})
        result.add(event)
        if(event.type=="context.compaction")compactions.add(result.lastIndex)
    }
    return foldNativeCompactionSummaries(result)
}
internal fun foldNativeCompactionSummaries(events:List<ChatEvent>):List<ChatEvent>{
    fun canonical(text:String)=canonicalNativeCompactionText(text)
    val hidden=mutableSetOf<Int>()
    events.forEachIndexed{index,compact->
        if(compact.type!="context.compaction"||compact.text.isBlank())return@forEachIndexed
        for(i in index-1 downTo 0){
            val event=events[i]
            if(event.threadId!=compact.threadId)continue
            if(event.type in TimelineTypes.summaryBoundary)break
            if(event.type!="message.delta")continue
            var start=i
            if(!event.textComplete&&event.itemId.isNotBlank())while(start>0){
                val prior=events[start-1]
                if(prior.type!="message.delta"||prior.threadId!=event.threadId||prior.itemId!=event.itemId||prior.textComplete)break
                start--
            }
            if(canonical(events.subList(start,i+1).joinToString(""){it.text})==canonical(compact.text))hidden.addAll(start..i)
            break
        }
    }
    return if(hidden.isEmpty())events else events.filterIndexed{index,_->index !in hidden}
}
// AGY 桌面端会话摘要会交替给出目录 id 与内部 id 的拼写（gemini-4-hydrogen
// 与 gemini-hydrogen），网关轮询据此连续发出同一模型的 model.changed。只折叠
// 同一 turn 内连续的桌面记录：同一模型之间、思考等级也没变化的记录丢弃；
// 同一模型只改思考等级时保留一条；真实模型变化保留首尾模型。其他渠道和
// 不同 turn 的切换原样保留。
internal fun foldNativeModelChanges(events:List<ChatEvent>):List<ChatEvent>{
    fun desktopEvent(event:ChatEvent)=event.type=="model.changed"&&(event.fromModel.startsWith("antigravity::desktop/")||event.toModel.startsWith("antigravity::desktop/"))
    if(events.none(::desktopEvent))return events
    val result=mutableListOf<ChatEvent>()
    var index=0
    while(index<events.size){
        val first=events[index]
        if(!desktopEvent(first)){result.add(first);index++;continue}
        var last=first
        var end=index+1
        while(end<events.size&&desktopEvent(events[end])&&events[end].threadId==first.threadId&&events[end].turnId==first.turnId){last=events[end];end++}
        val fromModel=first.fromModel
        val toModel=last.toModel
        val fromEffort=first.fromEffort.ifBlank{first.thinkingLevel}
        val toEffort=last.toEffort.ifBlank{last.thinkingLevel}
        val sameModel=fromModel.isNotBlank()&&toModel.isNotBlank()&&nativeSameModelId(fromModel,toModel)
        if(sameModel){
            if(fromEffort.isNotBlank()&&toEffort.isNotBlank()&&fromEffort!=toEffort)
                result.add(last.copy(fromModel=toModel,toModel=toModel,fromEffort=fromEffort,toEffort=toEffort,text=""))
            index=end;continue
        }
        result.add(if(end-index==1)last else last.copy(fromModel=fromModel,toModel=toModel,fromEffort=fromEffort,toEffort=toEffort,text=""))
        index=end
    }
    return result
}
internal fun orderNativeTurnEvents(events:List<ChatEvent>):List<ChatEvent>{
    val activityTypes=TimelineTypes.activity
    val starts=mutableMapOf<String,Int>();val ends=mutableMapOf<String,Int>()
    val owners=mutableMapOf<Int,String>();val items=mutableMapOf<String,String>()
    val duplicate=mutableSetOf<Int>();val replacements=mutableMapOf<Int,ChatEvent>();val aliases=mutableMapOf<String,String>()
    var active:String?=null;var recent:String?=null
    events.forEachIndexed{index,event->when(event.type){
        "turn.started"->{
            val id=event.turnId.ifBlank{"start:$index"}
            val prior=starts[id]
            if(prior==null){starts[id]=index;active=id;recent=id}
            else {
                duplicate.add(index)
                if(event.messageSource?.kind=="schedule"&&events[prior].messageSource?.kind!="schedule"){
                    replacements[prior]=event
                }
            }
        }
        "user.message"->if(!isInternalSubagentNotification(event)&&!event.steer)recent=null
        "turn.completed"->{
            if(event.turnId.isNotBlank()&&active?.startsWith("start:")==true&&event.turnId !in starts)aliases[event.turnId]=active!!
            val id=aliases[event.turnId]?:event.turnId.ifBlank{active?:recent.orEmpty()}
            if(id.isNotBlank()){
                val prior=ends[id]
                if(prior==null)ends[id]=index
                else {duplicate.add(index);if(isNativeHistory(event)&&!isNativeHistory(events[prior]))replacements[prior]=event}
                if(active==id)active=null
            }
        }
        in activityTypes->{
            val id=aliases[event.turnId]?:event.turnId.takeIf{it.isNotBlank()}?:items[event.itemId]?:active?:recent
            if(id!=null){owners[index]=id;if(event.itemId.isNotBlank())items[event.itemId]=id}
        }
    }}
    val moved=mutableSetOf<Int>();val before=mutableMapOf<Int,MutableList<ChatEvent>>()
    owners.forEach{(index,id)->ends[id]?.takeIf{it<index}?.let{end->
        var anchor=end
        var probe=anchor
        val start=starts[id]?:-1
        while(probe>0){
            if(probe-1<=start)break
            val prev=events[probe-1]
            if(prev.type=="message.delta"&&prev.phase!="commentary"){
                anchor=probe-1
                probe--
            }else if(prev.type=="diff.updated"||prev.type=="file.changed"){
                probe--
            }else break
        }
        moved.add(index);before.getOrPut(anchor){mutableListOf()}.add(events[index])
    }}
    if(moved.isEmpty()&&duplicate.isEmpty())return events
    // Late tool receipts belong before their own terminal marker, including
    // when a later user turn has already started. Never move another turn's work.
    return buildList{events.forEachIndexed{index,event->before[index]?.let{addAll(it)};if(index !in moved&&index !in duplicate)add(replacements[index]?:event)}}
}
// A reconnect baseline replaces this item's earlier fragments, without making
// the still-running response terminal. Keep the original position in the turn.
private fun isInternalSubagentNotification(event:ChatEvent):Boolean{
    if(event.type!="user.message")return false
    if(event.messageSource?.kind in setOf("subagent_notification","subagent-notification"))return true
    return nativeInternalNotificationText(event.text)
}
internal fun isNativeSubagentReceipt(event:ChatEvent):Boolean{
    if(event.type!="tool.completed"||event.activityGroupId.isNotBlank())return false
    if(event.itemId.startsWith("subagent-notification:")||event.itemId.startsWith("subagent-batch:"))return true
    val kind=event.messageSource?.kind
    if(!kind.isNullOrBlank())return kind in setOf("subagent_notification","subagent-notification")
    return nativeInternalNotificationText(event.text)
}
internal fun foldNativeMessageSnapshots(events:List<ChatEvent>):List<ChatEvent>{
    val result=mutableListOf<ChatEvent>()
    val items=mutableMapOf<Pair<String,String>,MutableList<Pair<String,Int>>>()
    for(event in events){
        if(event.type!="message.delta"||event.itemId.isBlank()){result.add(event);continue}
        val candidates=items.getOrPut(event.threadId to event.itemId){mutableListOf()}
        val matching=if(event.textComplete||event.textSnapshot)candidates.filter{(turnId,_)->
            turnId==event.turnId||turnId.isBlank()||event.turnId.isBlank()
        }else emptyList()
        if(matching.isNotEmpty()){
            val firstIndex=matching.first().second
            result[firstIndex]=event.copy(turnId=event.turnId.ifBlank{result[firstIndex].turnId})
            matching.drop(1).forEach{(_,index)->result[index]=result[index].copy(text="")}
        }else{
            candidates.add(event.turnId to result.size)
            result.add(event)
        }
    }
    return result
}
private fun appendReplyParagraph(target:StringBuilder,addition:String){
    if(addition.isEmpty())return
    if(target.isNotEmpty()){
        val trailing=if(target.endsWith("\n\n")) 2 else if(target.endsWith("\n")) 1 else 0
        val leading=if(addition.startsWith("\n\n")) 2 else if(addition.startsWith("\n")) 1 else 0
        val missing=(2-(trailing+leading)).coerceAtLeast(0)
        repeat(missing){target.append('\n')}
    }
    target.append(addition)
}
/** Reuse finished rows only while a single reply is growing. Refreshes, edits,
 * turn boundaries and approval changes go through the complete timeline. */
internal class NativeTimelineCache {
    private var previous:List<ChatEvent> = emptyList()
    private var previousBlocks:List<NativeBlock> = emptyList()
    private var previousThread=""
    private var previousRunning=false
    private var split=-1
    private var kept=0

    fun resolve(events:List<ChatEvent>,threadId:String,running:Boolean):List<NativeBlock>{
        if(previous===events&&previousThread==threadId&&previousRunning==running)return previousBlocks
        val updated=if(previousThread==threadId&&previousRunning==running&&previous.size>=16)
            extendReply(events,threadId,running) else null
        if(updated==null)split=-1
        val result=updated?:nativeTimeline(events,threadId,running=running)
        previous=events
        previousBlocks=result
        previousRunning=running
        previousThread=threadId
        return result
    }

    private fun extendReply(events:List<ChatEvent>,threadId:String,running:Boolean):List<NativeBlock>?{
        if(events.size<previous.size)return null
        val last=previous.last()
        if(last.type!="message.delta"||last.threadId!=threadId||last.itemId.isBlank())return null
        // Appends and replacement snapshots are both common. Check object identity
        // all the way back to the start so a mid-history edit cannot go unnoticed.
        for(i in 0 until previous.lastIndex)if(events[i]!==previous[i])return null
        val replacement=events[previous.lastIndex]
        if(replacement!==last&&last.copy(text=replacement.text)!=replacement)return null
        for(i in previous.lastIndex until events.size){
            val next=events[i]
            if(next.type!=last.type||next.threadId!=threadId||next.itemId!=last.itemId||next.turnId!=last.turnId||
                isNativeSubagentReceipt(next)||isInternalSubagentNotification(next)||nativeChecklistCarriesPlan(next))return null
            if(i>=previous.size&&next.eventId.isNotEmpty()&&previous.any{it.eventId==next.eventId})return null
        }
        if(split<0){
            val start=previous.indexOfLast{it.threadId==threadId&&it.type=="user.message"}
            if(start<=0||previous[start].steer||isInternalSubagentNotification(previous[start]))return null
            for(i in 0 until start){
                val e=previous[i]
                if(e.threadId==threadId&&(e.itemId==last.itemId||last.turnId.isNotBlank()&&e.turnId==last.turnId))return null
            }
            val active=previous.subList(start,previous.size)
            if(active.any{it.type=="turn.completed"||nativeChecklistCarriesPlan(it)||isNativeSubagentReceipt(it)})return null
            // Prove that rendering the active turn in isolation preserves its
            // exact keys, grouping, retry metadata and copy actions before reuse.
            val baseline=nativeTimeline(active,threadId,running=running)
            val count=previousBlocks.size-baseline.size
            if(count<=0||baseline.firstOrNull()?.event?.type!="user.message")return null
            // An isolated list starts at a boundary. History without lifecycle
            // markers inherits this bit from the preceding row instead.
            if(baseline.first().copy(boundary=previousBlocks[count].boundary)!=previousBlocks[count]||
                previousBlocks.subList(count+1,previousBlocks.size)!=baseline.subList(1,baseline.size))return null
            split=start
            kept=count
        }
        val tail=nativeTimeline(events.subList(split,events.size),threadId,running=running)
        if(tail.size!=previousBlocks.size-kept)return null
        for(i in tail.indices)if(tail[i].key!=previousBlocks[kept+i].key)return null
        return ArrayList<NativeBlock>(previousBlocks.size).apply{
            addAll(previousBlocks.subList(0,kept+1))
            addAll(tail.subList(1,tail.size))
        }
    }
}

fun nativeTimeline(events:List<ChatEvent>, threadId:String, warnings:Boolean=false, running:Boolean=false):List<NativeBlock> {
    val threadEvents=events.filter { it.threadId==threadId }
    val resolvedApprovals=mutableSetOf<String>()
    threadEvents.forEach { event ->
        if(event.type=="approval.resolved"&&event.approvalId.isNotBlank())resolvedApprovals.add(event.approvalId)
        nativeAnsweredApproval(event)?.let{resolvedApprovals.add(it)}
    }
    fun isResolvedQuestion(event:ChatEvent)=event.type=="approval.requested"&&event.approvalType=="question"&&(
        event.decision.isNotBlank()||event.status in TimelineTypes.resolvedApprovalStatus||
            (event.approvalId.isNotBlank()&&event.approvalId in resolvedApprovals)
        )
    fun isOutsideProcess(event:ChatEvent)=event.type=="turn.completed"||isNativeSubagentReceipt(event)||
        (event.type=="user.message"&&event.steer)||
        (event.type in TimelineTypes.outsideCompletedProcess&&!isResolvedQuestion(event))
    val result=mutableListOf<NativeBlock>()
    val runningCompactions=mutableSetOf<Int>()
    val ids=mutableSetOf<String>()
    val submitted=mutableSetOf<String>()
    val blockKeys=mutableSetOf<String>()
    var boundary=true
    var mergedText:StringBuilder?=null
    var mergedLastItemId=""
    var mergedItemStart=0
    var mergedLastEnded=false
    fun flushMergedText(){
        val text=mergedText?:return
        val previous=result.last()
        result[result.lastIndex]=previous.copy(event=previous.event.copy(text=text.toString()))
        mergedText=null
        mergedLastItemId=""
        mergedItemStart=0
        mergedLastEnded=false
    }
    nativeReconnectEvents(orderNativeTurnEvents(foldNativeModelChanges(foldNativeMessageSnapshots(threadEvents)))).forEachIndexed { index,incoming ->
        val internalNotification=isInternalSubagentNotification(incoming)
        val rawText=if(!internalNotification&&incoming.type=="user.message"&&EventIdSemantics.isHistory(incoming.eventId))nativeVisibleHistoryText(incoming.text) else incoming.text
        if(!internalNotification&&rawText.isBlank()&&incoming.type=="user.message"&&incoming.images.isEmpty()&&incoming.uploads.isEmpty()&&incoming.attachments.isEmpty())return@forEachIndexed
        val event=if(internalNotification){
            incoming.copy(
                type="tool.completed",
                title=incoming.title.ifBlank{"子代理已完成"},
                status=incoming.status.ifBlank{"ok"},
                text=incoming.text,
                detail=incoming.detail.ifBlank{incoming.text},
                itemId=incoming.itemId.ifBlank{incoming.eventId}
            )
        }else if(rawText==incoming.text)incoming else incoming.copy(text=rawText)
        if(event.eventId.isNotBlank()&&!ids.add(event.eventId))return@forEachIndexed
        if(event.type=="user.message"&&event.requestId.isNotBlank()&&!submitted.add(event.requestId))return@forEachIndexed
        // ZCode persists a bare user row for internal/steer bookkeeping with no
        // text or payload. It rendered as an empty outgoing bubble under the real
        // message, so drop only the fully empty ZCode rows.
        if(event.type=="user.message"&&nativeThreadAgent(event.threadId)=="zcode"&&
            event.text.isBlank()&&event.images.isEmpty()&&event.uploads.isEmpty()&&event.attachments.isEmpty())return@forEachIndexed
        if(event.type in TimelineTypes.text&&event.text.isEmpty()&&event.title.isBlank()&&event.detail.isBlank()&&!event.detailsDeferred&&event.activityGroupId.isBlank())return@forEachIndexed
        val previous=result.lastOrNull()
        val sameTurnCompat=previous?.event?.let{it.turnId.isBlank()||event.turnId.isBlank()||it.turnId==event.turnId}?:false
        val sameItemMerge=!boundary&&sameTurnCompat&&event.type in TimelineTypes.mergeable&&previous?.event?.type==event.type&&previous.event.itemId==event.itemId&&(event.type!="reasoning.summary"||event.itemId.isNotBlank())
        val sameTurnMessageMerge=!boundary&&sameTurnCompat&&event.type=="message.delta"&&previous?.event?.type=="message.delta"&&
            // Without a turn boundary, distinct item IDs are independent history rows.
            (event.turnId.isNotBlank()||previous.event.turnId.isNotBlank()||event.itemId.isBlank()||previous.event.itemId.isBlank())&&
            previous.event.phase!="commentary"&&event.phase!="commentary"
        if(sameItemMerge||sameTurnMessageMerge){
            if(mergedText==null){
                mergedText=StringBuilder(previous!!.event.text)
                mergedLastItemId=previous.event.itemId
                mergedItemStart=0
                mergedLastEnded=previous.event.textComplete||previous.event.textSnapshot
            }
            val sameCurrentItem=(event.itemId.isNotBlank()&&event.itemId==mergedLastItemId)||
                (event.itemId.isBlank()&&mergedLastItemId.isBlank()&&!mergedLastEnded&&!(event.textComplete||event.textSnapshot))
            if(sameCurrentItem){
                if((event.textComplete||event.textSnapshot)&&event.text.isNotEmpty())mergedText!!.setLength(mergedItemStart)
                mergedText!!.append(event.text)
                mergedLastEnded=mergedLastEnded||event.textComplete||event.textSnapshot
            }else{
                appendReplyParagraph(mergedText!!,event.text)
                mergedItemStart=(mergedText!!.length-event.text.length).coerceAtLeast(0)
                mergedLastItemId=event.itemId
                mergedLastEnded=event.textComplete||event.textSnapshot
            }
            val nextPhase=when{event.phase=="final_answer"||previous!!.event.phase=="final_answer"->"final_answer";event.phase.isNotBlank()->event.phase;else->previous.event.phase}
            val nextTurnId=previous!!.event.turnId.ifBlank{event.turnId}
            val nextDeferred=previous.event.detailsDeferred&&event.detailsDeferred
            if(nextPhase!=previous.event.phase||nextTurnId!=previous.event.turnId||nextDeferred!=previous.event.detailsDeferred||event.textComplete||event.textSnapshot){
                result[result.lastIndex]=previous.copy(event=previous.event.copy(
                    phase=nextPhase,turnId=nextTurnId,detailsDeferred=nextDeferred,textComplete=event.textComplete||previous.event.textComplete,textSnapshot=event.textSnapshot||previous.event.textSnapshot))
            }
            return@forEachIndexed
        }
        flushMergedText()
        if(event.type=="turn.completed"){
            runningCompactions.forEach{i->result[i]=result[i].copy(event=result[i].event.copy(status="cancelled"))}
            runningCompactions.clear()
        }
        if(event.type=="context.compaction"&&event.status!="running"){
            val active=runningCompactions.lastOrNull{compactionIndex->event.itemId.isBlank()||result[compactionIndex].event.itemId.isBlank()||result[compactionIndex].event.itemId==event.itemId}
            if(active!=null){result[active]=result[active].copy(event=event);runningCompactions.remove(active);return@forEachIndexed}
        }
        if(event.type in TimelineTypes.turnBoundary) {result.add(NativeBlock("lifecycle:$index",event));boundary=true;return@forEachIndexed}
        if(event.type=="warning"&&!warnings)return@forEachIndexed
        // 信息类事件（运行提示）既无标题也无正文时是纯噪音：渲染出来是一张
        // 展开后空白的卡片，什么都没说明。带结构化负载（队列行、思考档位）的
        // 不算空。
        if(event.type in setOf("thinking.level","queue.updated","model.changed","warning")&&
            event.title.isBlank()&&event.text.isBlank()&&event.detail.isBlank()&&
            event.steering.isEmpty()&&event.followUp.isEmpty()&&event.thinkingLevel.isBlank()&&
            (event.type!="model.changed"||(event.fromModel.isBlank()&&event.toModel.isBlank()&&event.fromEffort.isBlank()&&event.toEffort.isBlank())))return@forEachIndexed
        if(event.type !in TimelineTypes.visible){if(event.type in TimelineTypes.turnBoundary)boundary=true;return@forEachIndexed}
        if(!boundary&&previous!=null&&sameNativeCompaction(previous.event,event)) {
            result[result.lastIndex]=previous.copy(event=event)
        } else {
            // Live events and the saved transcript use different event IDs for the same
            // Codex item. Keep its LazyColumn identity when polling replaces the stream.
            val itemKey=EventIdSemantics.scopedItem(event)?.let{"${event.type}:item:$it"}
            val preferred=event.displayKey.ifBlank{itemKey.orEmpty()}
            val key=preferred.takeIf{it.isNotBlank()&&blockKeys.add(it)}?:event.eventId.ifBlank { "${event.type}:${event.itemId}:$index" }
            blockKeys.add(key)
            result.add(NativeBlock(key,event,boundary=boundary))
        }
        if(event.type=="context.compaction"){
            if(event.status=="running")runningCompactions.add(result.lastIndex) else runningCompactions.remove(result.lastIndex)
        }
        boundary=false
    }
    flushMergedText()
    val grouped=mutableListOf<NativeBlock>()
    // One growable list per folded activity group. Rebuilding the group's list for
    // every appended call (`activities + event`) copies the whole list again and
    // makes a long reply quadratic in its number of operations.
    val groupActivities=mutableListOf<MutableList<ChatEvent>?>()
    val segment=mutableListOf<NativeBlock>()
    val callGroups=mutableMapOf<Triple<String,String,String>,Int>()
    val latestCallByItem=mutableMapOf<Pair<String,String>,Int>()
    var fallbackTurn=0
    var activeTurnId=""
    fun callKey(event:ChatEvent,allowFileChange:Boolean=false):Triple<String,String,String>?{
        val id=event.itemId.ifBlank{event.commandId}
        val scope=event.turnId.ifBlank{activeTurnId.ifBlank{"scope:"+fallbackTurn}}
        return if((event.type.startsWith("tool.")||(allowFileChange&&event.type=="file.changed"))&&id.isNotBlank())Triple(event.threadId,scope,id) else null
    }
    val activityTypes=TimelineTypes.activity
    fun flush(){
        if(segment.isEmpty())return
        val activities=ArrayList<ChatEvent>(segment.size).also{target->segment.forEach{target.add(it.event)}}
        grouped.add(segment.first().copy(activities=activities))
        groupActivities.add(activities)
        segment.forEach{block->
            callKey(block.event)?.let{key->
                callGroups[key]=grouped.lastIndex
                latestCallByItem[key.first to key.third]=grouped.lastIndex
            }
        }
        segment.clear()
    }
    for(block in result){
        if(block.boundary)flush()
        if(isNativeSubagentReceipt(block.event)){
            flush()
            grouped.add(block.copy(activities=listOf(block.event)))
            groupActivities.add(null)
        }else if(block.event.type in activityTypes){
            val key=callKey(block.event,allowFileChange=true)
            val owner=key?.let{k->
                callGroups[k]?:if(block.event.turnId.isBlank()&&block.event.type!="tool.started")latestCallByItem[k.first to k.third] else null
            }
            val activities=owner?.let{groupActivities[it]}
            if(activities!=null)activities.add(block.event)
            else segment.add(block)
        }else {
            flush()
            when(block.event.type){
                "turn.started"->if(block.event.turnId.isNotBlank())activeTurnId=block.event.turnId
                "turn.completed"->activeTurnId=""
                "user.message"->{fallbackTurn++;activeTurnId=""}
            }
            grouped.add(block)
            groupActivities.add(null)
        }
    }
    flush()
    val folded=mutableListOf<NativeBlock>()
    data class GroupSlice(val blocks:List<NativeBlock>,val terminal:Boolean,val completed:Boolean,val failed:Boolean,val startedAt:String,val endedAt:String)
    val slices=mutableListOf<GroupSlice>()
    val currentSlice=mutableListOf<NativeBlock>()
    var sliceStartedAt=""
    var groupStartedAt=""
    var groupUserStartedAt=""
    var precedingUser:ChatEvent?=null
    var turnOpen=false
    var openTurnId=""
    val turnChanges=mutableListOf<ChatEvent>()
    var changeSummaryKey:String?=null
    fun isBlankMessage(block:NativeBlock)=block.event.type=="message.delta"&&block.event.text.isBlank()&&
        block.event.title.isBlank()&&block.event.detail.isBlank()&&!block.event.detailsDeferred&&
        block.event.activityGroupId.isBlank()&&!nativeAnswerContent(block.event.text).hasMemoryReferences
    fun flushSlice(completed:Boolean=false){
        if(currentSlice.isEmpty())return
        val closed=slices.lastOrNull()?.takeIf{!turnOpen&&it.terminal}
        // Late status/approval receipts extend a closed slice; they do not
        // reopen it or discard its completion timestamp.
        if(closed!=null)slices[slices.lastIndex]=closed.copy(blocks=closed.blocks+currentSlice)
        else slices.add(GroupSlice(currentSlice.toList(),terminal=false,completed=completed,failed=false,startedAt=sliceStartedAt,endedAt=""))
        currentSlice.clear()
    }
    fun finalizeGroup(resetUser:Boolean){
        flushSlice()
        val hasGroup=slices.any{it.blocks.isNotEmpty()}||precedingUser!=null
        if(!hasGroup){
            slices.clear()
            if(resetUser){precedingUser=null;groupStartedAt="";groupUserStartedAt="";sliceStartedAt=""}
            return
        }
        val lastSlice=slices.lastOrNull()
        val liveTail=!resetUser&&running
        val lastTerminal=!liveTail&&lastSlice?.terminal==true
        val ended=(!liveTail&&(lastSlice?.let{it.completed||it.terminal}?:false))||!running
        val rawFirstKey=slices.asSequence().flatMap{it.blocks.asSequence()}.firstOrNull()?.key
        slices.forEach{slice->turnChanges.addAll(slice.blocks.flatMap{it.activities})}
        if(changeSummaryKey==null&&turnChanges.isNotEmpty())changeSummaryKey=rawFirstKey
        val hasFinalAnswer=slices.any{slice->slice.blocks.any{it.event.type=="message.delta"&&it.event.phase=="final_answer"}}
        val summarize=lastTerminal||(!running&&(!turnOpen||hasFinalAnswer))||(resetUser&&!turnOpen&&turnChanges.isNotEmpty())
        val changedFiles=if(summarize)nativeFileChanges(turnChanges,includeLineCounts=false) else emptyList()
        val hasChanges=changedFiles.isNotEmpty()
        val groupEndedAt=slices.lastOrNull{it.terminal&&it.endedAt.isNotBlank()}?.endedAt.orEmpty()
        val effectiveStartedAt=groupUserStartedAt.ifBlank{groupStartedAt}

        data class ClassifiedItem(val kind:Int,val block:NativeBlock,val startedAt:String,val endedAt:String)
        val kindProcess=0;val kindFinal=1;val kindOutside=2
        val classified=mutableListOf<ClassifiedItem>()
        for(slice in slices){
            val clean=slice.blocks.filterNot{block->
                isBlankMessage(block)||((hasChanges||hasFinalAnswer)&&block.activities.isNotEmpty()&&block.activities.all{it.type=="diff.updated"&&it.activityGroupId.isBlank()})
            }
            if(clean.isEmpty())continue
            // A text block is a real final answer only when the protocol says
            // so (phase=final_answer) or no later same-turn text follows work
            // that continued after it. Pi/ZCode/OpenCode ACP segments carry no
            // phase: a segment the model spoke before calling tools and then
            // spoke again is intermediate progress, while consecutive segments
            // of one answer (no intervening work) and the turn's last unphased
            // text always stay outside, so a multi-part final is never folded
            // down to its last paragraph. File/diff receipts after a paragraph
            // are trailing records, not continuation work.
            fun continuesWork(block:NativeBlock)=block.activities.any{
                it.type.startsWith("tool.")||it.type=="reasoning.summary"||it.type=="plan.updated"||
                    it.type=="workflow.progress"||it.type.startsWith("subagent.")
            }||block.event.type=="reasoning.summary"||block.event.type=="plan.updated"||
                block.event.type=="workflow.progress"||block.event.type.startsWith("subagent.")
            val workPrefix=IntArray(clean.size+1)
            clean.forEachIndexed{workIndex,workBlock->workPrefix[workIndex+1]=workPrefix[workIndex]+if(continuesWork(workBlock))1 else 0}
            fun workBetween(from:Int,until:Int)=workPrefix[until]-workPrefix[from+1]>0
            val textCandidates=clean.indices.filter{workIndex->
                val candidate=clean[workIndex].event
                candidate.type=="message.delta"&&(candidate.phase=="final_answer"||
                    (candidate.phase!="commentary"&&candidate.text.isNotBlank()))
            }
            val finalIndices=mutableSetOf<Int>()
            clean.forEachIndexed{index,block->
                if(block.event.type!="message.delta")return@forEachIndexed
                val phase=block.event.phase
                if(phase=="commentary")return@forEachIndexed
                if(phase=="final_answer"||block.event.text.isBlank()){finalIndices.add(index);return@forEachIndexed}
                val ownTurn=block.event.turnId
                // Only the nearest later text decides: work between this
                // paragraph and the very next one means the model moved on;
                // speaking again without intervening work means this paragraph
                // belongs to the same answer as that next one.
                val nextText=textCandidates.firstOrNull{candidateIndex->
                    if(candidateIndex<=index)return@firstOrNull false
                    val candidate=clean[candidateIndex].event
                    candidate.turnId==ownTurn||candidate.turnId.isBlank()||ownTurn.isBlank()
                }
                val intermediate=nextText!=null&&workBetween(index,nextText)
                if(!intermediate)finalIndices.add(index)
            }
            clean.forEachIndexed{index,block->
                val kind=when{
                    index in finalIndices->kindFinal
                    isOutsideProcess(block.event)->kindOutside
                    else->kindProcess
                }
                classified.add(ClassifiedItem(kind,block,slice.startedAt,slice.endedAt))
            }
        }

        if(classified.any{it.kind==kindFinal}){
            val finalTexts=classified.filter{it.kind==kindFinal}.map{it.block.event.text.trim()}.filter{it.isNotEmpty()}.toSet()
            val processIndices=classified.indices.filter{classified[it].kind==kindProcess}
            val commentaryTexts=processIndices.map{classified[it].block.event}.filter{it.type=="message.delta"&&it.phase=="commentary"}.map{it.text.trim()}.filter{it.isNotEmpty()}
            val combinedCommentary=commentaryTexts.joinToString("\n")
            val combinedRawCommentary=processIndices.map{classified[it].block.event}.filter{it.type=="message.delta"&&it.phase=="commentary"}.joinToString(""){it.text}.trim()
            val wholeGroupCopied=commentaryTexts.isNotEmpty()&&(combinedCommentary in finalTexts||combinedRawCommentary in finalTexts)
            val lastNonCommentaryPos=classified.indexOfLast{it.kind==kindProcess&&!(it.block.event.type=="message.delta"&&it.block.event.phase=="commentary")}
            classified.removeAll(classified.filterIndexed{index,item->
                if(item.kind!=kindProcess||item.block.event.type!="message.delta"||item.block.event.phase!="commentary")false
                else{
                    val text=item.block.event.text.trim()
                    text.isNotEmpty()&&(text in finalTexts||wholeGroupCopied||(index>lastNonCommentaryPos&&finalTexts.any{it.endsWith(text)}))
                }
            })
        }

        val summaryKey=classified.firstOrNull()?.block?.key?:rawFirstKey
        val replyScope=summaryKey?.let{"group:$it"}.orEmpty()
        val collapse=ended&&(classified.any{it.kind==kindFinal}||classified.any{it.kind==kindProcess&&it.block.event.type!="context.compaction"})
        val groupOutputStart=folded.size
        val groupFinalFoldedIndices=mutableListOf<Int>()
        var closedFinalIndex=-1
        var closedFinalEndedAt=""
        var processEntryFoldedIndex=-1
        if(!collapse){
            classified.forEach{item->
                // Before the turn ends, an unphased segment that would fold as
                // intermediate progress is still part of the streamed reply:
                // keep it in the selection scope (commentary stays out). The
                // collapse branch scopes only kindFinal, so folded segments
                // stay out of the final selection and copy.
                val selectable=!ended&&item.block.event.type=="message.delta"&&
                    item.block.event.phase!="commentary"&&item.block.event.text.isNotBlank()
                val scoped=if(item.kind==kindFinal||selectable)item.block.copy(replyScope=replyScope) else item.block
                folded.add(scoped)
                if(item.kind==kindFinal){
                    groupFinalFoldedIndices.add(folded.lastIndex)
                    if(item.endedAt.isNotBlank()){closedFinalIndex=folded.lastIndex;closedFinalEndedAt=item.endedAt}
                }
            }
        }else{
            // One primary process entry per logical reply: every process run — before or
            // after the final answer, even when outside rows (errors/approvals/warnings)
            // split the runs — folds into the same "completed:" entry, so a group can
            // never show two "用时 …" headers. Outside rows and final answers stay
            // outside in event order; the entry sits where the first activity began.
            // Children are collected once and attached in a single copy: appending to
            // the immutable list per block would be quadratic on long replies.
            var entryIndex=-1
            var entryStartedAt=""
            var entryLastActivityAt=""
            val entryChildren= mutableListOf<NativeBlock>()
            fun scoped(item:ClassifiedItem):NativeBlock{
                val block=item.block
                return if(item.kind==kindFinal)block.copy(replyScope=replyScope) else block
            }
            for(item in classified){
                when(item.kind){
                    kindProcess->{
                        if(entryIndex<0)entryStartedAt=effectiveStartedAt.ifBlank{item.startedAt}
                        (item.block.activities.lastOrNull{it.createdAt.isNotBlank()}?.createdAt?:item.block.event.createdAt)
                            .takeIf{it.isNotBlank()}?.let{entryLastActivityAt=it}
                        if(entryIndex<0){
                            folded.add(NativeBlock("completed:${summaryKey?:item.block.key}",ChatEvent(type="process.completed",threadId=threadId,title="")))
                            entryIndex=folded.lastIndex
                        }
                        entryChildren.add(scoped(item))
                    }
                    kindFinal->{
                        folded.add(scoped(item))
                        groupFinalFoldedIndices.add(folded.lastIndex)
                    }
                    kindOutside->folded.add(item.block)
                }
            }
            if(entryIndex>=0){
                // A finished turn ends at its terminal slice so the last slice's final
                // answer generation time counts even when it carried no tool work; a
                // group still open at the next user message (mid-turn steer) ends at
                // its last activity instead.
                val endedAt=groupEndedAt.ifBlank{entryLastActivityAt}
                val title=nativeProcessDuration(entryStartedAt,endedAt)
                val completedEntry=folded[entryIndex].copy(
                    event=folded[entryIndex].event.copy(title=title),
                    children=entryChildren.toList(),
                    endedAt=if(lastTerminal&&groupFinalFoldedIndices.isEmpty())groupEndedAt else ""
                )
                val firstFinalIndex=groupFinalFoldedIndices.firstOrNull()
                if(firstFinalIndex!=null&&entryIndex>firstFinalIndex){
                    // Never render "用时 X秒" below the final reply when an interleaved
                    // final answer preceded the group's first process event.
                    folded.removeAt(entryIndex)
                    folded.add(firstFinalIndex,completedEntry)
                    processEntryFoldedIndex=firstFinalIndex
                    for(idx in groupFinalFoldedIndices.indices){
                        if(groupFinalFoldedIndices[idx]<entryIndex)groupFinalFoldedIndices[idx]++
                    }
                }else{
                    folded[entryIndex]=completedEntry
                    processEntryFoldedIndex=entryIndex
                }
            }
        }

        // A running callback can share the reply group, but must not revoke a
        // receipt already shown for a completed answer. Exclude its unfinished
        // text from the copy action until that continuation actually ends.
        if(!ended&&closedFinalIndex>=0){
            val copyText=groupFinalFoldedIndices.filter{it<=closedFinalIndex}
                .map{nativeAnswerText(folded[it].event.text)}.filter{it.isNotBlank()}.joinToString("\n\n")
            folded[closedFinalIndex]=folded[closedFinalIndex].copy(copyable=true,copyText=copyText,endedAt=closedFinalEndedAt)
        }
        if(ended){
            val answerTexts=ArrayList<String>(groupFinalFoldedIndices.size)
            var lastCopyIndex=-1
            for(idx in groupFinalFoldedIndices){
                val text=nativeAnswerText(folded[idx].event.text)
                if(text.isNotBlank()){
                    answerTexts.add(text)
                    lastCopyIndex=idx
                }
            }
            val combinedCopyText=answerTexts.joinToString("\n\n")
            val retryPromptValue=precedingUser?.takeIf{it.attachments.isEmpty()&&it.files.isEmpty()&&(it.text.isNotBlank()||it.images.isNotEmpty()||it.uploads.isNotEmpty())}
            val failedTurn=lastSlice?.failed==true
            val failedIndex=if(lastSlice?.completed!=true)(groupOutputStart until folded.size).lastOrNull{folded[it].event.type=="error"&&!folded[it].event.willRetry}?:-1 else -1
            val retryIndex=if(failedIndex>=0)failedIndex else lastCopyIndex
            if(lastCopyIndex>=0){
                folded[lastCopyIndex]=folded[lastCopyIndex].copy(copyable=true,copyText=combinedCopyText,endedAt=if(lastTerminal)groupEndedAt else "")
            }
            if(retryIndex>=0){
                folded[retryIndex]=folded[retryIndex].copy(retryPrompt=retryPromptValue,retryFailure=failedIndex>=0||failedTurn)
            }
        }
        if(hasChanges)folded.add(NativeBlock("files:"+changeSummaryKey,ChatEvent(type="files.summary",threadId=threadId,fileChanges=changedFiles),activities=turnChanges.toList()))
        if(summarize||(resetUser&&!turnOpen)){turnChanges.clear();changeSummaryKey=null}
        if(lastTerminal&&hasGroup&&groupFinalFoldedIndices.isEmpty()&&processEntryFoldedIndex<0&&groupEndedAt.isNotBlank())folded.add(NativeBlock("ended:${summaryKey?:groupEndedAt}",ChatEvent(type="run.ended",threadId=threadId),endedAt=groupEndedAt))
        slices.clear()
        if(resetUser){precedingUser=null;groupStartedAt="";groupUserStartedAt="";sliceStartedAt=""}
    }
    // Wake receipts are only real when the parent turn had already ended and
    // the gateway woke it again. Ordinary returns while the parent is running
    // belong to the current process instead of a divider.
    var wakePending=false
    var receiptDividerKey:String?=null
    var receiptDividerTurnId=""
    val receiptProcessSeen=mutableSetOf<String>()
    var receiptSegment=0
    // Every receipt already rendered (divider card or process row), so the
    // same receipt arriving again as the other kind of copy — live internal
    // conversion vs history envelope, in either order — merges into the one
    // card/row instead of showing both styles side by side.
    val emittedSubagentReceipts=mutableListOf<NativeEmittedSubagentReceipt>()
    fun emittedReceiptRecord(eventId:String,blockKey:String,divider:Boolean,event:ChatEvent)=NativeEmittedSubagentReceipt(
        eventId=eventId,blockKey=blockKey,divider=divider,turnId=event.turnId.trim(),
        targetKeys=nativeSubagentReceiptTargets(event).map(::nativeSubagentTargetKey).filter{it.isNotBlank()}.toSet(),
        status=nativeSubagentReceiptStatus(event),structured=nativeSubagentNotificationState(event)!=NativeToolLifecycle.UNKNOWN,
        result=nativeSubagentReceiptResult(event),createdAt=event.createdAt,
        batch=nativeSubagentBatchReceipt(event),roundId=event.subagentReceipt?.roundId.orEmpty(),
    )
    fun findEmittedReceipt(receipt:ChatEvent,targetKeys:Set<String>,status:String):NativeEmittedSubagentReceipt?{
        val batch=nativeSubagentBatchReceipt(receipt)
        if(batch!=null)return emittedSubagentReceipts.firstOrNull{it.batch!=null&&nativeSameSubagentBatchReceipt(it.batch,batch)}
        val round=receipt.subagentReceipt?.roundId.orEmpty()
        return emittedSubagentReceipts.firstOrNull{
            if(it.batch!=null)return@firstOrNull false
            if(round.isNotBlank()&&it.roundId.isNotBlank())return@firstOrNull it.roundId==round
            nativeSameSubagentReceipt(it,receipt.turnId.trim(),targetKeys,status,
            nativeSubagentNotificationState(receipt)!=NativeToolLifecycle.UNKNOWN,
            nativeSubagentReceiptResult(receipt),receipt.createdAt)}
    }
    fun findReceiptEventById(eventId:String):ChatEvent?{
        fun search(blocks:List<NativeBlock>):ChatEvent?{
            for(block in blocks){
                if(block.event.eventId==eventId)return block.event
                block.activities.firstOrNull{it.eventId==eventId}?.let{return it}
                search(block.children)?.let{return it}
            }
            return null
        }
        return search(currentSlice)?:search(slices.flatMap{it.blocks})?:search(folded)
    }
    fun removeReceiptBlocks(eventId:String){
        fun clean(blocks:List<NativeBlock>):List<NativeBlock> = blocks.mapNotNull{block->
            if(block.event.eventId==eventId&&isNativeSubagentReceipt(block.event))null
            else if(block.children.isNotEmpty()){
                val children=clean(block.children)
                if(children.isEmpty())null else block.copy(children=children)
            }else block
        }
        currentSlice.removeAll{it.event.eventId==eventId&&isNativeSubagentReceipt(it.event)}
        for(i in slices.indices){
            val slice=slices[i];val cleaned=clean(slice.blocks)
            if(cleaned.size!=slice.blocks.size)slices[i]=slice.copy(blocks=cleaned)
        }
        val cleanedFolded=clean(folded)
        if(cleanedFolded.size!=folded.size){folded.clear();folded.addAll(cleanedFolded)}
    }
    fun mergeReceiptIntoRendered(eventId:String,incoming:ChatEvent):Boolean{
        val existing=findReceiptEventById(eventId)?:return false
        val merged=mergeNativeSubagentReceipt(existing,incoming)
        fun mergeBlocks(blocks:List<NativeBlock>):List<NativeBlock> = blocks.map{block->
            when{
                block.event.eventId==eventId&&isNativeSubagentReceipt(block.event)->block.copy(
                    event=merged,activities=block.activities.map{if(it.eventId==eventId)merged else it})
                block.children.isNotEmpty()->block.copy(children=mergeBlocks(block.children))
                else->block
            }
        }
        for(i in currentSlice.indices){
            if(currentSlice[i].event.eventId==eventId)currentSlice[i]=currentSlice[i].copy(
                event=merged,activities=currentSlice[i].activities.map{if(it.eventId==eventId)merged else it})
        }
        for(i in slices.indices){
            val slice=slices[i];val mergedBlocks=mergeBlocks(slice.blocks)
            if(mergedBlocks!=slice.blocks)slices[i]=slice.copy(blocks=mergedBlocks)
        }
        val mergedFolded=mergeBlocks(folded)
        if(mergedFolded!=folded){folded.clear();folded.addAll(mergedFolded)}
        val recordIndex=emittedSubagentReceipts.indexOfFirst{it.eventId==eventId&&!it.divider}
        if(recordIndex>=0)emittedSubagentReceipts[recordIndex]=emittedReceiptRecord(eventId,"",false,merged)
        return true
    }
    fun mergeReceiptIntoDivider(blockKey:String,incoming:ChatEvent):Boolean{
        val index=folded.indexOfFirst{it.key==blockKey}
        if(index<0)return false
        val merged=mergeNativeSubagentReceipt(folded[index].event,incoming)
        folded[index]=folded[index].copy(event=merged)
        val recordIndex=emittedSubagentReceipts.indexOfFirst{it.blockKey==blockKey}
        if(recordIndex>=0)emittedSubagentReceipts[recordIndex]=emittedReceiptRecord(merged.eventId,blockKey,true,merged)
        return true
    }
    for(block in grouped){
        if(isNativeSubagentReceipt(block.event)){
            val receipt=block.event
            val status=nativeSubagentReceiptStatus(receipt)
            val targets=nativeSubagentReceiptTargets(receipt)
            val targetKeys=targets.map(::nativeSubagentTargetKey).filter{it.isNotBlank()}.toSet()
            val turn=receipt.turnId.trim()
            val dividerKey=receiptDividerKey
            val dividerEvent=dividerKey?.let{key->folded.firstOrNull{it.key==key}?.event}
            // One receipt per woken turn, and replay copies of the same receipt
            // merge into it: a second identical divider is always a duplicate.
            // Batch cards carry their own batch/receipt/version identity; never
            // fold a different batch or version into the current divider.
            val mergeInto=dividerKey!=null&&dividerEvent!=null&&(
                (wakePending&&(turn.isBlank()||receiptDividerTurnId.isBlank()||turn==receiptDividerTurnId))||
                    (turn.isNotBlank()&&turn==receiptDividerTurnId)
                )&&nativeCanMergeSubagentReceipts(dividerEvent,receipt)
            if(mergeInto){
                if(dividerKey!=null&&mergeReceiptIntoDivider(dividerKey,receipt)){
                    wakePending=false
                    continue
                }
                receiptDividerKey=null
                receiptDividerTurnId=""
            }
            if(receipt.messageSource?.resumed==true&&wakePending){
                var dividerReceipt=receipt
                var dividerStatus=status
                var dividerTargets=targets
                val emitted=findEmittedReceipt(receipt,targetKeys,status)
                if(emitted!=null&&emitted.divider){
                    // A reliable copy of the divider already shown (different
                    // turn label, same receipt) folds into it, never a second card.
                    if(mergeReceiptIntoDivider(emitted.blockKey,receipt)){wakePending=false;continue}
                }else if(emitted!=null){
                    // The same receipt already rendered as a process row inside
                    // the parent turn: the wake card replaces that row, carrying
                    // the merged targets/status/result of both copies.
                    val existingEvent=findReceiptEventById(emitted.eventId)
                    if(existingEvent!=null){
                        removeReceiptBlocks(emitted.eventId)
                        emittedSubagentReceipts.remove(emitted)
                        dividerReceipt=mergeNativeSubagentReceipt(existingEvent,receipt)
                        dividerStatus=nativeSubagentReceiptStatus(dividerReceipt).ifBlank{status}
                        dividerTargets=nativeSubagentReceiptTargets(dividerReceipt)
                    }
                }
                val openTurnStart=if(turnOpen&&currentSlice.isEmpty())sliceStartedAt else ""
                if(openTurnStart.isNotBlank())turnOpen=false
                finalizeGroup(resetUser=true)
                val key="subagent-resumed:${block.key}"
                val resumedEvent=nativeSubagentResumedEvent(threadId,dividerReceipt,dividerStatus,dividerTargets)
                folded.add(NativeBlock(key,resumedEvent))
                emittedSubagentReceipts.add(emittedReceiptRecord(resumedEvent.eventId,key,true,dividerReceipt))
                receiptDividerKey=key
                receiptDividerTurnId=turn
                wakePending=false
                val startAt=openTurnStart.ifBlank{receipt.createdAt}
                if(startAt.isNotBlank())groupStartedAt=startAt
                if(openTurnStart.isNotBlank()){turnOpen=true;sliceStartedAt=openTurnStart}
                continue
            }
            // In-turn receipts keep their reply scope but render outside folded tools.
            val normalized=receipt.copy(
                status=status.ifBlank{receipt.status},
                title=nativeSubagentReceiptTitle(receipt,status),
            )
            // A reliable copy of a receipt already shown — as the wake card
            // above or as an earlier process row — merges into that one
            // rendering instead of adding a second style for the same return.
            val emitted=findEmittedReceipt(receipt,targetKeys,status)
            if(emitted!=null){
                if(emitted.divider){
                    if(mergeReceiptIntoDivider(emitted.blockKey,normalized))continue
                }else if(mergeReceiptIntoRendered(emitted.eventId,normalized))continue
            }
            // Batch cards carry a batch/receipt/version identity and are
            // already deduplicated by findEmittedReceipt above. The legacy
            // itemId+status fallback would swallow a newer version of the
            // same batch.
            val identity=receipt.subagentReceipt?.roundId.orEmpty().ifBlank{targetKeys.sorted().joinToString("|")}
                .ifBlank{receipt.itemId.ifBlank{receipt.eventId}}
            if(nativeSubagentBatchReceipt(receipt)==null&&identity.isNotBlank()&&!receiptProcessSeen.add("$receiptSegment#$identity#$status"))continue
            currentSlice.add(block.copy(event=normalized,activities=emptyList()))
            emittedSubagentReceipts.add(emittedReceiptRecord(normalized.eventId,"",false,normalized))
            continue
        }
        when(block.event.type){
            "turn.started"->{
                // Native scheduled wakes do not have a user message to close the previous group.
                if(block.event.messageSource?.kind=="schedule"){
                    finalizeGroup(resetUser=true)
                    wakePending=false
                    receiptDividerKey=null
                    receiptDividerTurnId=""
                    receiptProcessSeen.clear()
                    receiptSegment++
                }
                flushSlice(completed=true)
                turnOpen=true
                openTurnId=block.event.turnId
                sliceStartedAt=block.event.createdAt
                if(groupStartedAt.isBlank())groupStartedAt=block.event.createdAt
            }
            "turn.completed"->{
                // Do not let an earlier overlapping turn's late turn.completed close
                // a newer active turn group prematurely.
                val endedTurnId=block.event.turnId
                if(turnOpen&&openTurnId.isNotBlank()&&endedTurnId.isNotBlank()&&endedTurnId!=openTurnId){
                    continue
                }
                val failed=block.event.status=="error"||block.event.status=="failed"
                val completed=block.event.status !in TimelineTypes.failedStatus
                val sliceBlocks=currentSlice.toMutableList()
                // 同 Web 折叠：失败轮只剩"结束于"，原因整条丢失。保留失败行，
                // 让渲染端能展示可读原因；用户主动停止(interrupted)不算失败。
                // 服务端投影在真实失败轮总是带原因（item-2 修复）；没有原因的
                // 失败元数据已在末条回答上（endedAt/retryFailure），不再额外建卡。
                if(failed&&(block.event.text.isNotBlank()||block.event.detail.isNotBlank())){
                    sliceBlocks.add(block.copy(key=block.key.ifBlank{"failed-turn:${block.event.eventId}:${block.event.createdAt}"}))
                }
                slices.add(GroupSlice(sliceBlocks,terminal=true,completed=completed,failed=failed,startedAt=sliceStartedAt,endedAt=block.event.createdAt))
                currentSlice.clear()
                turnOpen=false
                openTurnId=""
                sliceStartedAt=""
                // The parent ended here; a receipt that follows is a real wake.
                wakePending=true
                receiptSegment++
            }
            // Guidance (改为引导) redirects the running turn instead of starting a
            // new one, so the turn.completed that follows is not a real ending.
            // Not treating the steer bubble as this turn's prompt keeps that
            // incomplete turn from getting its own "结束于 …" row.
            "user.message"->{
                // 引导 = 并入当前回复：steer 气泡不拆回复组、不重置计时，
                // 只按事件顺序留在组内；真正的用户消息才结束当前组并开新组。
                if(block.event.steer){currentSlice.add(block);continue}
                wakePending=false
                receiptDividerKey=null
                receiptDividerTurnId=""
                receiptProcessSeen.clear()
                receiptSegment++
                val openTurnStart=if(turnOpen&&currentSlice.isEmpty())sliceStartedAt else ""
                finalizeGroup(resetUser=true)
                folded.add(block)
                precedingUser=block.event.takeUnless{nativeScheduledMessage(it)!=null||it.steer}
                val startAt=openTurnStart.ifBlank{block.event.createdAt}
                groupUserStartedAt=startAt
                if(startAt.isNotBlank())groupStartedAt=startAt
                if(openTurnStart.isNotBlank())sliceStartedAt=openTurnStart
            }
            else->currentSlice.add(block)
        }
    }
    // Reaching the live buffer's end is not a new user-message boundary.
    finalizeGroup(resetUser=false)
    val newestUser=folded.indexOfLast{it.event.type=="user.message"}
    val newestAnswer=folded.indexOfLast{it.retryPrompt!=null||it.retryFailure}
    val retryTrimmed=folded.mapIndexed{index,block->if((index==newestAnswer&&index>newestUser&&!running)||(block.retryPrompt==null&&!block.retryFailure))block else block.copy(retryPrompt=null,retryFailure=false)}
    // The checklist lives where its turn's first plan event landed. Attaching it
    // to the top-level block (not into the collapsible process group) keeps it in
    // the transcript at that point and scrolls with the messages; a later
    // snapshot of the same turn replaces the content of this same card.
    if(threadEvents.none(::nativeChecklistCarriesPlan))return retryTrimmed
    return nativeAttachChecklists(retryTrimmed,nativeChecklistSnapshots(threadEvents,threadId),nativeChecklistAnchors(threadEvents,threadId))
}

/**
 * Attach each turn's latest checklist to the block holding that turn's first
 * plan event. The anchor is resolved against the built blocks (not the raw
 * stream) so a plan that ended up inside a folded process group still puts the
 * card at that group's position; the renderer draws it above the group.
 */
internal fun nativeAttachChecklists(
    blocks: List<NativeBlock>,
    snapshots: Map<String, NativeChecklistSnapshot>,
    anchors: Map<String, String>,
): List<NativeBlock> {
    if (snapshots.isEmpty() || anchors.isEmpty()) return blocks
    val scopeByAnchor = anchors.entries.associate { (scope, anchor) -> anchor to scope }
    if (scopeByAnchor.isEmpty()) return blocks
    fun carries(block: NativeBlock): String? {
        val own = scopeByAnchor[block.event.eventId]
        if (own != null) return own
        val activity = block.activities.firstNotNullOfOrNull { scopeByAnchor[it.eventId] }
        if (activity != null) return activity
        return block.children.firstNotNullOfOrNull { carries(it) }
    }
    var attached = false
    val result = blocks.map { block ->
        val scope = carries(block) ?: return@map block
        val steps = snapshots[scope]?.takeUnless { it.cleared }?.steps.orEmpty()
        if (steps.isEmpty()) block else {
            attached = true
            block.copy(checklist = steps, checklistTurn = scope)
        }
    }
    return if (attached) result else blocks
}
fun nativeProcessDuration(start:String,end:String):String {
    val seconds=runCatching{java.time.Duration.between(java.time.Instant.parse(start),java.time.Instant.parse(end)).seconds}.getOrNull()?:return "处理过程"
    if(seconds<0)return "处理过程"
    return if(seconds<60)"用时 ${seconds}秒" else "用时 ${seconds/60}分 ${seconds%60}秒"
}
private val nativeHistoryAbortedRegex=Regex("^<turn_aborted>\\s*The user interrupted the previous turn on purpose\\.[\\s\\S]*?</turn_aborted>\\s*$",RegexOption.IGNORE_CASE)
private val nativeHistoryAmbientRegex=Regex("<in-app-browser-context source=\"ambient-ui-state\">([\\s\\S]*?)</in-app-browser-context>\\s*",RegexOption.IGNORE_CASE)
private val nativeHistoryMyRequestRegex=Regex("^## My request(?: for Codex)?:\\s*",RegexOption.IGNORE_CASE)
private fun nativeVisibleHistoryText(input:String):String {
    if(!input.contains("<turn_aborted",ignoreCase=true)&&!input.contains("<in-app-browser-context",ignoreCase=true))return input.trim()
    if(nativeHistoryAbortedRegex.matches(input.trim()))return ""
    var removed=false
    var text=nativeHistoryAmbientRegex.replace(input){match->
        if(match.groupValues[1].contains("This block is automatically supplied ambient UI state")){removed=true;""}else match.value
    }.trim()
    if(removed)text=text.replaceFirst(nativeHistoryMyRequestRegex,"")
    return text.trim()
}
fun nativeQueueError(value:String):String {
    if(value.contains("thread not found",true))return "会话连接已失效，消息已保留，请重试"
    if(value.contains("active writer",true)||value.contains("桌面版仍持有"))return "等待桌面会话连接，消息已保留"
    if(value.contains("timeout",true)||value.contains("超时"))return "连接超时，消息已保留，请重试"
    return value
}
fun nativePath(path:String)=path.replace('\\','/').removePrefix("//?/").trimEnd('/').lowercase()

internal data class NativeSubagentReceiptTarget(val threadId:String,val name:String="")

private val nativeSubagentNotificationTagRegex=Regex("<subagent_notification>([\\s\\S]*?)</subagent_notification>",RegexOption.IGNORE_CASE)

internal fun nativeCleanReceiptAgentName(raw:String):String {
    val trimmed=raw.trim()
    if(trimmed.isBlank()||trimmed in setOf("子代理","subagent","跨助手"))return ""
    if(trimmed.startsWith("你是父会话派发的统一子代理"))return ""
    // A project path ("项目目录：F:\\...", a drive/UNC/absolute path) identifies
    // where the child ran, not who it is; it must never occupy the card title.
    if(trimmed.startsWith("项目目录"))return ""
    if(Regex("^[A-Za-z]:[\\\\/]").containsMatchIn(trimmed))return ""
    if(trimmed.startsWith("\\\\"))return ""
    if(trimmed.startsWith("~/")||trimmed.startsWith("~\\"))return ""
    if(Regex("^/(?:Users|home|root|private|var|tmp|mnt|media|opt|srv|workspace)/").containsMatchIn(trimmed))return ""
    if(Regex("^/[A-Za-z]:/").containsMatchIn(trimmed))return ""
    return trimmed
}

internal fun nativeSubagentReceiptTargets(event:ChatEvent):List<NativeSubagentReceiptTarget> {
    if(event.itemId.startsWith("subagent-batch:"))return emptyList()
    val ordered=LinkedHashMap<String,String>()
    fun record(id:String,name:String){
        val cleanId=id.trim()
        val cleanName=nativeCleanReceiptAgentName(name)
        if(cleanId.isNotBlank()){
            val prev=ordered[cleanId].orEmpty()
            if(prev.isBlank()||cleanName.isNotBlank()&&prev.isBlank())ordered[cleanId]=cleanName
        }else if(cleanName.isNotBlank()){
            ordered["__name__:${ordered.size}:$cleanName"]=cleanName
        }
    }
    val rawPayload=event.detail.ifBlank{event.text}
    if(rawPayload.isNotBlank()){
        nativeSubagentNotificationTagRegex.findAll(rawPayload).forEach{match->
            val body=match.groupValues[1].trim()
            val parsed=runCatching{org.json.JSONObject(body)}.getOrNull()
            if(parsed!=null){
                val id=parsed.optString("agent_path")
                    .ifBlank{parsed.optString("agent_id")}
                    .ifBlank{parsed.optString("threadId")}
                    .ifBlank{parsed.optString("thread_id")}
                val name=parsed.optString("agent_nickname")
                    .ifBlank{parsed.optString("agent_name")}
                    .ifBlank{parsed.optString("nickname")}
                    .ifBlank{parsed.optString("preset")}
                    .ifBlank{parsed.optString("role")}
                    .ifBlank{parsed.optString("agent_role")}
                record(id,name)
            }
        }
    }
    val itemId=event.itemId.trim()
    if(itemId.startsWith("subagent-notification:")){
        itemId.removePrefix("subagent-notification:")
            .split('|')
            .map{it.trim()}
            .filter{it.isNotBlank()}
            .forEach{id->
                val srcName=if(event.messageSource?.threadId==id)event.messageSource.name else ""
                record(id,srcName)
            }
    }
    val src=event.messageSource
    if(src!=null){
        val srcId=src.threadId.trim()
        val srcName=nativeCleanReceiptAgentName(src.name)
        if(srcId.isNotBlank()){
            val prev=ordered[srcId].orEmpty()
            if(prev.isBlank())ordered[srcId]=srcName
        }else if(ordered.isEmpty()&&srcName.isNotBlank()){
            record("",srcName)
        }
    }
    return ordered.entries.map{(key,name)->
        val id=if(key.startsWith("__name__:"))"" else key
        NativeSubagentReceiptTarget(threadId=id,name=name)
    }
}

internal data class NativeSubagentBatchReceipt(
    val threadId:String,
    val batchId:String,
    val receiptId:String="",
    val version:String="",
    val state:String="",
)

private fun nativeReceiptLabeledValue(raw:String,vararg labels:String):String {
    if(raw.isBlank())return ""
    for(line in raw.replace("\r\n","\n").replace('\r','\n').lineSequence()){
        val trimmed=line.trim()
        for(label in labels){
            if(trimmed.startsWith(label)){
                val value=trimmed.removePrefix(label).trim()
                if(value.isNotBlank())return value
            }
        }
    }
    return ""
}

private fun nativeReceiptStructuredState(raw:String):String=when(raw.trim().lowercase()){
    "completed","ok","success"->"ok"
    "failed","error","errored"->"error"
    "interrupted","stopped","cancelled","canceled"->"stopped"
    else->""
}

internal fun nativeSubagentBatchReceipt(event:ChatEvent):NativeSubagentBatchReceipt? {
    if(!event.itemId.startsWith("subagent-batch:"))return null
    val raw=event.detail.ifBlank{event.text}
    val structured=event.subagentReceipt
    val batchId=event.itemId.removePrefix("subagent-batch:").trim()
        .ifBlank{structured?.taskId.orEmpty().trim()}
        .ifBlank{nativeReceiptLabeledValue(raw,"批次：","批次:")}
        .ifBlank{event.messageSource?.threadId.orEmpty().trim()}
    if(batchId.isBlank())return null
    val receiptId=structured?.roundId.orEmpty().trim()
        .ifBlank{nativeReceiptLabeledValue(raw,"回执：","回执:")}
    val version=structured?.version.orEmpty().trim()
        .ifBlank{nativeReceiptLabeledValue(raw,"版本：","版本:")}
    val state=nativeReceiptStructuredState(structured?.state.orEmpty())
    return NativeSubagentBatchReceipt(
        threadId=event.threadId.trim(),
        batchId=batchId,
        receiptId=receiptId,
        version=version,
        state=state,
    )
}

internal fun nativeSameSubagentBatchReceipt(
    first:NativeSubagentBatchReceipt,
    second:NativeSubagentBatchReceipt,
):Boolean {
    if(first.batchId.isBlank()||second.batchId.isBlank()||first.batchId!=second.batchId)return false
    if(first.threadId.isNotBlank()&&second.threadId.isNotBlank()&&first.threadId!=second.threadId)return false
    if(first.receiptId.isNotBlank()&&second.receiptId.isNotBlank()&&first.receiptId!=second.receiptId)return false
    if(first.version.isNotBlank()&&second.version.isNotBlank()&&first.version!=second.version)return false
    if(first.state.isNotBlank()&&second.state.isNotBlank()&&first.state!=second.state)return false
    val receiptMatch=first.receiptId.isNotBlank()&&first.receiptId==second.receiptId
    val versionMatch=first.version.isNotBlank()&&first.version==second.version
    if(receiptMatch||versionMatch)return true
    return first.receiptId.isBlank()&&second.receiptId.isBlank()&&
        first.version.isBlank()&&second.version.isBlank()
}

internal fun nativeCanMergeSubagentReceipts(existing:ChatEvent,incoming:ChatEvent):Boolean {
    val existingBatch=nativeSubagentBatchReceipt(existing)
    val incomingBatch=nativeSubagentBatchReceipt(incoming)
    if((existingBatch==null)!=(incomingBatch==null))return false
    if(existingBatch!=null&&incomingBatch!=null)return nativeSameSubagentBatchReceipt(existingBatch,incomingBatch)
    val a=existing.subagentReceipt?.roundId.orEmpty()
    val b=incoming.subagentReceipt?.roundId.orEmpty()
    return a.isBlank()||b.isBlank()||a==b
}

private fun nativeSubagentStatusValue(raw:String):String = when(raw.trim().lowercase()){
    "error","errored","failed","denied","rejected" -> "error"
    "stopped","cancelled","canceled","interrupted","aborted","shutdown" -> "stopped"
    "ok","completed","success","done","finished" -> "ok"
    else -> ""
}

/** The receipt's own structured status when it has one, else the gateway event status. */
internal fun nativeSubagentReceiptStatus(event:ChatEvent):String = when(nativeSubagentNotificationState(event)){
    NativeToolLifecycle.ERROR -> "error"
    NativeToolLifecycle.STOPPED -> "stopped"
    NativeToolLifecycle.OK -> "ok"
    else -> nativeSubagentStatusValue(event.status)
}

internal fun nativeSubagentTargetKey(target:NativeSubagentReceiptTarget):String = when{
    target.threadId.isNotBlank() -> "id:${target.threadId}"
    target.name.isNotBlank() -> "name:${target.name}"
    else -> ""
}

/**
 * Carries target identity for the divider without showing the raw payload. The
 * original notification block is kept verbatim when it exists so its structured
 * status survives; only targets that block does not cover get a minimal one.
 */
private fun nativeSubagentReceiptCarrier(targets:List<NativeSubagentReceiptTarget>,vararg sources:ChatEvent):String{
    val blocks=mutableListOf<String>()
    val covered=mutableSetOf<String>()
    for(source in sources){
        val raw=source.detail.ifBlank{source.text}
        for(match in nativeSubagentNotificationTagRegex.findAll(raw)){
            val obj=runCatching{org.json.JSONObject(match.groupValues[1])}.getOrNull()
            val id=obj?.optString("agent_path").orEmpty().ifBlank{obj?.optString("agent_id").orEmpty()}
            if(id.isNotBlank()&&!covered.add(id))continue
            blocks.add(match.value)
        }
    }
    for(target in targets){
        if(target.threadId.isNotBlank()&&target.threadId in covered)continue
        if(target.threadId.isBlank()&&target.name.isBlank())continue
        blocks.add(org.json.JSONObject().apply{
            if(target.threadId.isNotBlank())put("agent_id",target.threadId)
            if(target.name.isNotBlank())put("agent_name",target.name)
        }.let{"<subagent_notification>$it</subagent_notification>"})
    }
    return blocks.joinToString("\n")
}

private fun mergeNativeSubagentTargets(
    first:List<NativeSubagentReceiptTarget>,
    second:List<NativeSubagentReceiptTarget>,
):List<NativeSubagentReceiptTarget>{
    val merged=LinkedHashMap<String,NativeSubagentReceiptTarget>()
    (first+second).forEach{target->
        val key=nativeSubagentTargetKey(target)
        if(key.isBlank())return@forEach
        val previous=merged[key]
        merged[key]=when{
            previous==null -> target
            previous.name.isBlank()&&target.name.isNotBlank() -> previous.copy(name=target.name)
            else -> previous
        }
    }
    return merged.values.toList()
}

private fun mergeNativeSubagentReceiptStatus(existing:ChatEvent,incoming:ChatEvent):String{
    val existingOwn=nativeSubagentReceiptStatus(existing)
    val incomingOwn=nativeSubagentReceiptStatus(incoming)
    val existingStructured=nativeSubagentNotificationState(existing)!=NativeToolLifecycle.UNKNOWN
    val incomingStructured=nativeSubagentNotificationState(incoming)!=NativeToolLifecycle.UNKNOWN
    // The notification's own status outranks the status of whatever envelope
    // carried it; only compare like with like.
    val values=when{
        existingStructured&&!incomingStructured -> listOf(existingOwn)
        incomingStructured&&!existingStructured -> listOf(incomingOwn)
        else -> listOf(existingOwn,incomingOwn)
    }
    return when{
        values.any{it=="error"} -> "error"
        values.any{it=="stopped"} -> "stopped"
        values.any{it=="ok"} -> "ok"
        else -> ""
    }
}

private fun mergeNativeMessageSource(first:NativeMessageSource?,second:NativeMessageSource?):NativeMessageSource?=when{
    first==null->second
    second==null->first
    else->first.copy(
        kind=first.kind.ifBlank{second.kind},
        name=first.name.ifBlank{second.name},
        threadId=first.threadId.ifBlank{second.threadId},
        avatar=first.avatar.ifBlank{second.avatar},
        automationId=first.automationId.ifBlank{second.automationId},
        resumed=first.resumed||second.resumed,
    )
}

private fun mergeNativeSubagentReceiptMeta(first:NativeSubagentReceipt?,second:NativeSubagentReceipt?):NativeSubagentReceipt?=when{
    first==null->second
    second==null->first
    else->NativeSubagentReceipt(
        taskId=first.taskId.ifBlank{second.taskId},
        childId=first.childId.ifBlank{second.childId},
        roundId=first.roundId.ifBlank{second.roundId},
        roundOrdinal=first.roundOrdinal?:second.roundOrdinal,
        tokens=(second.tokens+first.tokens).distinctBy{it.roundId},
        state=first.state.ifBlank{second.state},
        version=first.version.ifBlank{second.version},
    )
}

private fun nativeBatchDetailCandidate(event:ChatEvent):Pair<String,Boolean>{
    val raw=event.detail.replace("\r\n","\n").replace('\r','\n').trim()
    return raw to event.detailsDeferred
}

private fun nativeBatchDetailScore(event:ChatEvent,detail:String):Int{
    var score=if(event.detailsDeferred)0 else 1_000_000
    score+=detail.length*10
    if(detail.contains("版本：")||detail.contains("版本:"))score+=100
    if(detail.contains("已自动接续父任务"))score+=50
    if(detail.contains("成员：")||detail.contains("成员:"))score+=20
    return score
}

private fun mergeNativeBatchReceiptDetail(existing:ChatEvent,incoming:ChatEvent):Pair<String,Boolean>{
    val first=nativeBatchDetailCandidate(existing)
    val second=nativeBatchDetailCandidate(incoming)
    if(first.first.isBlank()&&second.first.isBlank())return "" to (first.second||second.second)
    if(first.first.isBlank())return second
    if(second.first.isBlank())return first
    if(first.first==second.first)return first.first to (first.second&&second.second)
    val firstScore=nativeBatchDetailScore(existing,first.first)
    val secondScore=nativeBatchDetailScore(incoming,second.first)
    return if(secondScore>firstScore)second else first
}

private fun mergeNativeSubagentReceipt(existing:ChatEvent,incoming:ChatEvent):ChatEvent{
    val batch=nativeSubagentBatchReceipt(existing)!=null
    val targets=mergeNativeSubagentTargets(nativeSubagentReceiptTargets(existing),nativeSubagentReceiptTargets(incoming))
    val ids=targets.map{it.threadId}.filter{it.isNotBlank()}.distinct()
    val status=mergeNativeSubagentReceiptStatus(existing,incoming)
    val carrier=nativeSubagentReceiptCarrier(targets,existing,incoming)
    val batchDetail=if(batch)mergeNativeBatchReceiptDetail(existing,incoming) else null
    val detail=if(batchDetail!=null)batchDetail.first else nativeSubagentReceiptDetail(carrier,existing,incoming).ifBlank{existing.detail.ifBlank{incoming.detail}}
    return existing.copy(
        turnId=existing.turnId.ifBlank{incoming.turnId},
        itemId=if(ids.isEmpty())existing.itemId.ifBlank{incoming.itemId} else "subagent-notification:"+ids.joinToString("|"),
        detail=detail,
        status=status.ifBlank{existing.status.ifBlank{incoming.status}},
        messageSource=mergeNativeMessageSource(existing.messageSource,incoming.messageSource),
        detailsDeferred=if(batchDetail!=null)batchDetail.second else existing.detailsDeferred,
        subagentReceipt=mergeNativeSubagentReceiptMeta(existing.subagentReceipt,incoming.subagentReceipt),
        updatedAt=existing.updatedAt.ifBlank{incoming.updatedAt},
    )
}

/** Carrier wrappers plus the plain result prose, so neither copy form loses
 * its result when the two are merged (wrapper JSON escapes its status value). */
private fun nativeSubagentReceiptDetail(carrier:String,vararg sources:ChatEvent):String{
    val results=sources.map{nativeSubagentReceiptResult(it)}.filter{it.isNotBlank()&&!carrier.contains(it)}.distinct()
    return (listOf(carrier)+results).filter{it.isNotBlank()}.distinct().joinToString("\n\n")
}

private fun nativeSubagentResumedEvent(
    threadId:String,
    receipt:ChatEvent,
    status:String,
    targets:List<NativeSubagentReceiptTarget>,
):ChatEvent{
    val ids=targets.map{it.threadId}.filter{it.isNotBlank()}.distinct()
    return ChatEvent(
        type="subagent.resumed",
        threadId=threadId,
        turnId=receipt.turnId,
        eventId=receipt.eventId,
        itemId=if(ids.isEmpty())receipt.itemId else "subagent-notification:"+ids.joinToString("|"),
        title=receipt.title,
        createdAt=receipt.createdAt,
        updatedAt=receipt.updatedAt,
        text=when(status){"error"->"子代理执行失败";"stopped"->"子代理已停止";else->"子代理已返回，继续处理"},
        detail=nativeSubagentReceiptDetail(nativeSubagentReceiptCarrier(targets,receipt),receipt).ifBlank{receipt.detail.ifBlank{receipt.text}},
        status=status,
        detailsDeferred=receipt.detailsDeferred,
        messageSource=receipt.messageSource,
        subagentReceipt=receipt.subagentReceipt,
        requestId=receipt.requestId,
        replayed=receipt.replayed,
        subagent=receipt.subagent,
    )
}

/** Keeps the generated status label in sync without rewriting a real tool title. */
private fun nativeSubagentReceiptTitle(event:ChatEvent,status:String):String{
    val generated=event.title in setOf("子代理已完成","子代理执行失败","子代理已停止")||event.title.startsWith("子代理结果 · ")
    if(!generated)return event.title
    return when(status){
        "error" -> "子代理执行失败"
        "stopped" -> "子代理已停止"
        "ok" -> "子代理已完成"
        else -> event.title
    }
}

/**
 * The result prose a receipt carries, in display form. A wrapper notification
 * keeps its result inside the structured status value; a server receipt
 * already carries the plain result; an MCP envelope unwraps to its text.
 * The raw wrapper JSON itself is never display {@code text}.
 */
internal fun nativeSubagentReceiptResult(event:ChatEvent):String{
    val raw=event.detail.ifBlank{event.text}.trim()
    if(raw.isBlank())return ""
    val parts=mutableListOf<String>()
    for(match in nativeSubagentNotificationTagRegex.findAll(raw)){
        val statusObj=runCatching{org.json.JSONObject(match.groupValues[1])}.getOrNull()?.optJSONObject("status")?:continue
        listOf("completed","errored","error","interrupted","shutdown").forEach{key->
            val value=statusObj.opt(key)
            if(value is String&&value.isNotBlank())parts.add(value.trim())
        }
    }
    if(parts.isNotEmpty())return parts.joinToString("\n\n")
    if(nativeSubagentNotificationTagRegex.containsMatchIn(raw)){
        // A carrier wrapper without a status value (merged targets only):
        // any plain result prose appended after it is the display text.
        return nativeSubagentNotificationTagRegex.replace(raw,"").trim()
    }
    val obj=runCatching{org.json.JSONObject(raw)}.getOrNull()
    if(obj!=null){
        val content=obj.optJSONArray("content")
        if(content!=null){
            val texts=(0 until content.length()).mapNotNull{index->
                val part=content.optJSONObject(index)?:return@mapNotNull null
                part.optString("text").takeIf{part.optString("type")=="text"&&it.isNotBlank()}
            }
            if(texts.isNotEmpty())return texts.joinToString("\n")
        }
        for(key in listOf("result","summary","message","output","text")){
            val value=obj.optString(key).trim()
            if(value.isNotBlank())return value
        }
    }
    return raw
}

private fun nativeSubagentResultKey(result:String):String=result.replace("\r\n","\n").trim()

/** One already-rendered subagent receipt, kept so a second copy of the same
 * receipt (live conversion vs history projection, in either arrival order)
 * merges into it instead of rendering a second card/row. */
internal data class NativeEmittedSubagentReceipt(
    val eventId:String,
    val blockKey:String,
    val divider:Boolean,
    val turnId:String,
    val targetKeys:Set<String>,
    val status:String,
    val structured:Boolean,
    val result:String,
    val createdAt:String,
    val batch:NativeSubagentBatchReceipt?=null,
    val roundId:String="",
)

/**
 * Reliable same-receipt test. A child id / item id alone never merges across
 * turns: the same native child can succeed in one parent turn and fail in a
 * later one. Copies merge only on target overlap plus a turn, timestamp or
 * result agreement that a distinct later receipt would not share.
 */
internal fun nativeSameSubagentReceipt(
    emitted:NativeEmittedSubagentReceipt,
    turnId:String,
    targetKeys:Set<String>,
    status:String,
    structured:Boolean,
    result:String,
    createdAt:String,
):Boolean{
    val overlap=emitted.targetKeys.isNotEmpty()&&targetKeys.isNotEmpty()&&emitted.targetKeys.intersect(targetKeys).isNotEmpty()
    if(emitted.targetKeys.isNotEmpty()&&targetKeys.isNotEmpty()&&!overlap)return false
    // Two structured notifications reporting different states are different
    // receipts; an unstructured envelope never outranks a structured status.
    if(emitted.structured&&structured&&emitted.status.isNotBlank()&&status.isNotBlank()&&emitted.status!=status)return false
    val turnEqual=emitted.turnId.isNotBlank()&&emitted.turnId==turnId
    val turnConflict=emitted.turnId.isNotBlank()&&turnId.isNotBlank()&&emitted.turnId!=turnId
    val resultKey=nativeSubagentResultKey(result)
    val emittedResult=nativeSubagentResultKey(emitted.result)
    val resultEqual=emittedResult.isNotBlank()&&emittedResult==resultKey
    val resultContains=minOf(emittedResult.length,resultKey.length)>=32&&
        (emittedResult.contains(resultKey)||resultKey.contains(emittedResult))
    val timeEqual=emitted.createdAt.isNotBlank()&&emitted.createdAt==createdAt
    return when{
        turnConflict->overlap&&resultEqual&&timeEqual
        turnEqual->overlap||resultEqual||resultContains||timeEqual
        else->overlap&&(resultEqual||resultContains||timeEqual)
    }
}
