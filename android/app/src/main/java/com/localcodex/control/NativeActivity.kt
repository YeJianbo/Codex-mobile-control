package com.localcodex.control

internal fun nativeIsReasoningGroup(events:List<ChatEvent>):Boolean {
    if(events.isEmpty())return false
    // 服务器紧凑占位复用组首事件：首条是思考不等于纯思考组。activityCount>0
    // 表示组内确有操作（工具/文件/计划），必须走工具组行（含展开态 kind），
    // 否则回填前按纯思考渲染、回填后变工具行，行高与展开态双双闪变。
    if(events.any{it.activityCount>0})return false
    return events.all{it.type=="reasoning.summary"}
}

internal fun nativeActivityDisclosure(vm:NativeViewModel,block:NativeBlock):androidx.compose.runtime.MutableState<Boolean>{
    val reasoningOnly=nativeIsReasoningGroup(block.activities)
    return vm.timelineDisclosure(block.event.threadId,if(reasoningOnly)"reasoning" else "tools",block.key)
}

internal fun nativeSingleProcessChild(block:NativeBlock):NativeBlock?{
    if(block.checklist.isNotEmpty()||block.retryPrompt!=null||block.retryFailure)return null
    val child=block.children.singleOrNull()?.takeIf{it.activities.isNotEmpty()&&it.children.isEmpty()}?:return null
    // A start event without output has no expanded body to carry across completion.
    val only=child.activities.singleOrNull()
    val emptyStart=only?.type=="tool.started"&&!only.detailsDeferred&&only.activityGroupId.isBlank()&&
        only.detail.isBlank()&&only.text.isBlank()&&only.command.isBlank()&&only.files.isEmpty()&&only.fileChanges.isEmpty()
    return child.copy(key=if(emptyStart)block.key else child.key,endedAt=child.endedAt.ifBlank{block.endedAt})
}

internal fun hydrateNativeActivities(
    events:List<ChatEvent>,
    groups:Map<Pair<String,String>,List<ChatEvent>>,
    details:Map<Pair<String,String>,ChatEvent>,
):List<ChatEvent>{
    if(groups.isEmpty()&&details.isEmpty())return events
    data class ExactCallKey(val threadId:String,val turnId:String,val type:String,val call:String)
    data class BucketCallKey(val bucket:Int,val threadId:String,val type:String,val call:String)
    val expandedIds=mutableSetOf<Pair<String,String>>()
    val expandedExactCalls=mutableSetOf<ExactCallKey>()
    val expandedBucketCalls=mutableSetOf<BucketCallKey>()
    val bucketTurnIds=mutableMapOf<BucketCallKey,MutableSet<String>>()
    var bucket=0
    for(event in events){
        if(event.type=="user.message"){bucket++;continue}
        val group=if(event.activityGroupId.isNotBlank())groups[event.threadId to event.activityGroupId]?.takeIf{it.firstOrNull()?.threadId==event.threadId} else null
        if(group!=null){
            group.forEach{item->
                if(item.eventId.isNotBlank())expandedIds.add(item.threadId to item.eventId)
                val call=item.itemId.ifBlank{item.commandId}
                if(call.isNotBlank()){
                    if(item.turnId.isNotBlank())expandedExactCalls.add(ExactCallKey(item.threadId,item.turnId,item.type,call))
                    val bKey=BucketCallKey(bucket,item.threadId,item.type,call)
                    expandedBucketCalls.add(bKey)
                    if(item.turnId.isNotBlank())bucketTurnIds.getOrPut(bKey){mutableSetOf()}.add(item.turnId)
                }
            }
        }else{
            val call=event.itemId.ifBlank{event.commandId}
            if(call.isNotBlank()&&event.turnId.isNotBlank()){
                bucketTurnIds.getOrPut(BucketCallKey(bucket,event.threadId,event.type,call)){mutableSetOf()}.add(event.turnId)
            }
        }
    }
    var hydrated:ArrayList<ChatEvent>?=null
    fun output(index:Int):ArrayList<ChatEvent> = hydrated?:ArrayList<ChatEvent>(events.size).also{
        it.addAll(events.subList(0,index));hydrated=it
    }
    fun detail(event:ChatEvent):ChatEvent{
        val restored=details[event.threadId to event.eventId]?.takeIf{it.threadId==event.threadId}?:return event
        return if(event.type=="reasoning.summary"&&event.activitySummary.isNotBlank())
            restored.copy(activitySummary=event.activitySummary) else restored
    }
    val seenExpanded=mutableSetOf<Pair<String,String>>()
    var curBucket=0
    events.forEachIndexed{index,event->
        if(event.type=="user.message")curBucket++
        val group=if(event.activityGroupId.isNotBlank())groups[event.threadId to event.activityGroupId]?.takeIf{it.firstOrNull()?.threadId==event.threadId} else null
        if(group!=null){
            val target=output(index)
            val titledItem=if(event.activitySummary.isNotBlank())group.indexOfFirst{it.type=="reasoning.summary"} else -1
            group.forEachIndexed{itemIndex,item->
                if(item.eventId.isBlank()||seenExpanded.add(item.threadId to item.eventId)){
                    val restored=detail(item)
                    target.add(if(itemIndex==titledItem&&restored.type=="reasoning.summary")
                        restored.copy(activitySummary=event.activitySummary) else restored)
                }
            }
        }else{
            val call=event.itemId.ifBlank{event.commandId}
            val duplicatedById=event.eventId.isNotBlank()&&(event.threadId to event.eventId) in expandedIds
            val duplicatedByCall=call.isNotBlank()&&if(event.turnId.isNotBlank()){
                ExactCallKey(event.threadId,event.turnId,event.type,call) in expandedExactCalls
            }else{
                val bKey=BucketCallKey(curBucket,event.threadId,event.type,call)
                bKey in expandedBucketCalls&&(bucketTurnIds[bKey]?.size?:0)<=1
            }
            if(duplicatedById||duplicatedByCall){
                output(index)
            }else{
                val restored=detail(event)
                if(restored!==event)output(index).add(restored) else hydrated?.add(event)
            }
        }
    }
    return hydrated?:events
}

/**
 * 新一轮 /events 会给同一活动组换上新 groupId（first|newTail，首事件不变），
 * 已缓存的旧组按完整 groupId 命不中、占位又被 nativeActivityItems 跳过，
 * 已展开的长详情行随之整段消失。渲染层在精确组到达前改用同 thread、同
 * 首事件（同轮兼容）的已缓存真实成员顶住行位；新组一到，state 里的占位
 * 被精确水合一次性替换，行 key 不变，阅读锚点不漂。
 * 只按缓存原样返回，绝不把旧成员写进新 groupId 的缓存键——否则
 * loadActivity 会误判已加载、不再请求新组。同一首事件不会在同
 * thread 的两个不同组里复现，turnId 已知时再要求同轮，防串组。
 */
internal fun nativeFallbackActivityGroup(
    groups:Map<Pair<String,String>,List<ChatEvent>>,
    placeholder:ChatEvent,
):List<ChatEvent>?{
    if(placeholder.activityGroupId.isBlank())return null
    // 精确组已在缓存：水合路径负责替换，这里不越权。
    if(groups.containsKey(placeholder.threadId to placeholder.activityGroupId))return null
    val firstId=placeholder.activityGroupId.substringBefore('|').ifBlank{placeholder.eventId}
    if(firstId.isBlank())return null
    var best:List<ChatEvent>?=null
    for((key,members) in groups){
        if(key.first!=placeholder.threadId||key.second==placeholder.activityGroupId||members.isEmpty())continue
        if(members.firstOrNull()?.threadId!=placeholder.threadId)continue
        val sameFirst=key.second.substringBefore('|')==firstId||members.firstOrNull()?.eventId==firstId
        if(!sameFirst)continue
        if(placeholder.turnId.isNotBlank()){
            val turns=members.mapNotNull{it.turnId.takeIf(String::isNotBlank)}.toSet()
            if(turns.isNotEmpty()&&placeholder.turnId !in turns)continue
        }
        // 同首事件的后续版本成员只会更全；等量时取后写入者（最新回包）。
        if(best==null||members.size>=best.size)best=members
    }
    return best
}

/**
 * 展开行清单：回退结果只装进本次调用的临时映射，再走 hydrateNativeActivities
 * 的既有替换/去重/排序（live 事件若与组内成员重叠会被去掉，与精确回填同序），
 * 临时映射不写真实缓存；全无命中时与旧逻辑一致（占位跳过）。
 */
internal fun nativeActivityItemsWithFallback(
    activities:List<ChatEvent>,
    running:Boolean=false,
    fallback:(ChatEvent)->List<ChatEvent>?,
):List<NativeActivityItem>{
    if(activities.none{it.activityGroupId.isNotBlank()})return nativeActivityItems(activities,running)
    val temporaryGroups=mutableMapOf<Pair<String,String>,List<ChatEvent>>()
    activities.filter{it.activityGroupId.isNotBlank()}.forEach{placeholder->
        fallback(placeholder)?.let{members->
            temporaryGroups[placeholder.threadId to placeholder.activityGroupId]=members
        }
    }
    return nativeActivityItems(hydrateNativeActivities(activities,temporaryGroups,emptyMap()),running)
}

internal data class NativeActivityItem(
    val key:String,val title:String,val type:String,val status:String,val files:List<String>,
    val eventIds:List<String>,val deferred:Boolean,val sourceEvents:List<ChatEvent>,
){
    val parsed:NativeParsedToolCall by lazy{
        nativeParseToolEvents(sourceEvents,type,title)
    }
    val variant:NativeToolVariant=run{
        val titleHint=sourceEvents.firstOrNull{it.title.isNotBlank()&&it.title !in setOf("输出","执行完成","工具调用")}?.title.orEmpty().ifBlank{title}
        val toolHint=sourceEvents.firstOrNull{it.toolName.isNotBlank()}?.toolName.orEmpty()
        val inputCommand=sourceEvents.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&it.command.isNotBlank()}?.command.orEmpty()
        val inputDetail=sourceEvents.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&(it.detail.isNotBlank()||it.toolDetails.isNotBlank())}?.let{it.detail.ifBlank{it.toolDetails}}.orEmpty()
        val commandHint=inputCommand.ifBlank{inputDetail}
        nativeClassifyTool(titleHint,commandHint,type,toolHint)
    }
    val command:String get()=parsed.command
    val cwd:String get()=parsed.cwd
    val input:String get()=parsed.input
    val output:String get()=parsed.output
    val error:String get()=parsed.error
    val exitCode:Int? get()=parsed.exitCode
    val durationSeconds:Long? get()=parsed.durationSeconds
    val summaryText:String get()=parsed.summary

    val hasDetails:Boolean=sourceEvents.any{event->when(event.type){
        "file.changed"->event.diff.isNotBlank()||event.files.isNotEmpty()||event.detail.isNotBlank()
        "diff.updated"->event.diff.isNotBlank()
        "reasoning.summary"->nativeReasoningText(event.text.ifBlank{event.detail}).trim().isNotBlank()
        "plan.updated","context.compaction"->event.text.isNotBlank()||event.detail.isNotBlank()
        else->event.command.isNotBlank()||event.text.isNotBlank()||event.detail.isNotBlank()||event.toolDetails.isNotBlank()||event.exitCode!=null||event.durationMs!=null
    }}
    val knownChange:Boolean=type=="file.changed"||type=="diff.updated"
    val isChange:Boolean by lazy{knownChange||parsed.isChange}

    // The operation list only needs metadata. Build the body once, after opening the row.
    val detail:String by lazy{
        if(isChange){
            val patch=sourceEvents.firstNotNullOfOrNull{
                it.diff.takeIf{d->d.isNotBlank()}?:it.command.takeIf{c->c.contains("*** Begin Patch")}?:it.text.takeIf{t->t.contains("*** Begin Patch")}
            }
            if(patch!=null)return@lazy patch
        }
        if(type=="reasoning.summary"){
            val raw=nativeReasoningBody(sourceEvents)
            return@lazy nativeReasoningText(raw).trim()
        }
        if(type in setOf("file.changed","diff.updated","plan.updated","context.compaction","workflow.progress")){
            val body=StringBuilder()
            for(event in sourceEvents){
                val next=nativeActivityBody(event)
                if(next.isNotBlank()){
                    body.setLength(0)
                    body.append(next)
                }
            }
            return@lazy body.toString()
        }

        // Output and command formatting with partitioned sections
        val rawFallback=buildString{
            for(event in sourceEvents){
                val next=nativeActivityBody(event)
                if(next.isNotBlank()&&indexOf(next)<0){
                    if(isNotBlank())append('\n')
                    append(next)
                }
            }
        }
        nativeFormatToolDetail(parsed,rawFallback)
    }
}

internal data class NativePreparedActivityDetail(
    val entry:NativeActivityItem,
    val text:String,
    val isChange:Boolean,
    val input:String="",
    val output:String="",
    val error:String="",
    val cwd:String="",
    val exitCode:Int?=null,
    val variant:NativeToolVariant=NativeToolVariant.OTHERS,
)

internal fun prepareNativeActivityDetail(entry:NativeActivityItem):NativePreparedActivityDetail{
    val body=entry.detail
    val p=entry.parsed
    return NativePreparedActivityDetail(
        entry=entry,
        text=body,
        isChange=entry.isChange,
        input=p.command.ifBlank{p.input},
        output=p.output,
        error=p.error,
        cwd=p.cwd,
        exitCode=p.exitCode,
        variant=p.variant,
    )
}

private fun nativeActivityBody(event:ChatEvent):String=when(event.type){
    "reasoning.summary"->nativeReasoningText(event.text.ifBlank{event.detail}).trim()
    "file.changed"->event.diff.ifBlank{event.files.joinToString("\n").ifBlank{event.detail}}
    "diff.updated"->event.diff
    "plan.updated","context.compaction","workflow.progress"->event.text.ifBlank{event.detail}
    "tool.output"->event.text.ifBlank{event.detail}
    "tool.completed"->event.text.ifBlank{event.toolDetails.ifBlank{event.command.ifBlank{event.detail}}}
    "tool.started"->event.command.ifBlank{event.text.ifBlank{event.toolDetails.ifBlank{event.detail}}}
    else->event.text.ifBlank{event.command.ifBlank{event.toolDetails.ifBlank{event.detail}}}
}

internal fun nativeActivityLabel(value:String):String = value.trim().lineSequence().firstOrNull().orEmpty().trim()
    .replace(Regex("^#{1,6}\\s+"),"")
    .removeSurrounding("**").removeSurrounding("__").removeSurrounding("`").trim()

internal fun nativeToolTitle(value:String):String =
    nativeShellTitle(value)?:if(Regex("^[\"']?[A-Za-z]:[\\\\/]").containsMatchIn(value.trimStart()))"运行命令" else nativeActivityLabel(value)

private class ActivityDraft(val key:String,var title:String,val type:String,var status:String,var files:List<String> = emptyList()){
    val events=mutableListOf<ChatEvent>()
    fun finish()=NativeActivityItem(key,title,type,status,files,events.map{it.eventId},events.any{it.detailsDeferred},events.toList())
}

internal fun nativeReasoningBody(events:List<ChatEvent>):String=buildString{
    events.forEach{event->
        val chunk=event.text.ifEmpty{event.detail}
        // 仅在快照/完成事件携带非空正文时重置缓冲，避免空结束帧清空流式累积内容。
        if((event.textComplete||event.textSnapshot)&&chunk.isNotEmpty())setLength(0)
        append(chunk)
    }
}

internal fun nativeActivityItems(events:List<ChatEvent>,running:Boolean=false):List<NativeActivityItem>{
    val result=mutableListOf<ActivityDraft>()
    val tools=mutableMapOf<String,ActivityDraft>()
    val latestToolKeyByCall=mutableMapOf<Pair<String,String>,String>()
    val summaries=mutableMapOf<String,ActivityDraft>()
    val reasoningOccurrences=mutableMapOf<String,Int>()
    val snapshots=mutableMapOf<String,ActivityDraft>()
    val toolCalls=mutableSetOf<Pair<String,String>>()
    val bucketTurnIds=mutableMapOf<Triple<Int,String,String>,MutableSet<String>>()
    var scanBucket=0
    events.forEach{e->
        if(e.type=="user.message"){scanBucket++;return@forEach}
        if(!e.type.startsWith("tool."))return@forEach
        val call=e.itemId.ifBlank{e.commandId.ifBlank{e.displayKey}}
        if(call.isNotBlank()){
            val scopedCall=if(e.turnId.isBlank())call else "${e.turnId}:$call"
            toolCalls.add(e.threadId to scopedCall)
        }
        val bare=e.itemId.ifBlank{e.commandId}
        if(bare.isNotBlank()&&e.turnId.isNotBlank()){
            bucketTurnIds.getOrPut(Triple(scanBucket,e.threadId,bare)){mutableSetOf()}.add(e.turnId)
        }
    }
    var curBucket=0

    events.forEachIndexed{index,event->
        // A tool or a reply ends this reasoning block, even if the adapter reuses its item ID.
        if(event.type!="reasoning.summary")summaries.clear()
        if(event.type=="user.message"){
            curBucket++
            latestToolKeyByCall.clear()
            return@forEachIndexed
        }
        if(event.activityGroupId.isNotBlank())return@forEachIndexed

        if(event.type=="reasoning.summary"){
            val title=nativeActivityLabel(event.title).ifBlank{"思考摘要"}
            // 不把动态变化的 title 拼进 identity，避免无 itemId 的流式思考被拆成多条。
            val identity=event.threadId+":"+event.turnId+":"+event.itemId.ifBlank{"untitled"}
            val previous=summaries[identity]
            // 两段都没有 itemId：标题按前缀增长（"The"→"The user asked"）是同一段流式思考，
            // 标题互不为前缀则是两段独立思考，必须各占一条。
            val split=previous!=null&&event.itemId.isBlank()&&previous.events.firstOrNull()?.itemId.isNullOrBlank()&&
                run{
                    val a=nativeActivityLabel(previous.events.lastOrNull()?.title.orEmpty())
                    val b=nativeActivityLabel(event.title)
                    a.isNotBlank()&&b.isNotBlank()&&a!=b&&!(a.startsWith(b)||b.startsWith(a))
                }
            if(split)summaries.remove(identity)
            val draft=summaries[identity]?:run{
                val occurrence=reasoningOccurrences.getOrDefault(identity,0)
                reasoningOccurrences[identity]=occurrence+1
                ActivityDraft("reasoning:$identity:$occurrence",title,event.type,event.status).also{
                    summaries[identity]=it
                    result.add(it)
                }
            }
            if(event.status.isNotBlank())draft.status=event.status
            draft.events.add(event)
            return@forEachIndexed
        }

        val matchingToolKey=if(event.type=="file.changed"&&event.itemId.isNotBlank()){
            val fcKey=if(event.turnId.isBlank())event.itemId else "${event.turnId}:${event.itemId}"
            val uniqueTurn=(bucketTurnIds[Triple(curBucket,event.threadId,event.itemId)]?.size?:0)<=1
            if((event.threadId to fcKey) in toolCalls)fcKey else if(event.turnId.isBlank()&&uniqueTurn&&latestToolKeyByCall.containsKey(event.threadId to event.itemId))event.itemId else null
        }else null
        if(event.type in setOf("file.changed","diff.updated","plan.updated","context.compaction")&&matchingToolKey==null){
            val title=when(event.type){"file.changed"->"编辑文件";"diff.updated"->"查看改动";"plan.updated"->"更新计划";else->"压缩上下文"}
            val key="${event.type}:${if(event.type in setOf("plan.updated","diff.updated"))"current" else event.itemId.ifBlank{event.eventId.ifBlank{index.toString()}}}"
            val draft=snapshots.getOrPut(key){ActivityDraft(key,title,event.type,event.status,event.files).also{result.add(it)}}
            if(event.status.isNotBlank())draft.status=event.status
            if(event.files.isNotEmpty())draft.files=event.files
            draft.events.add(event)
            return@forEachIndexed
        }

        if(event.type=="workflow.progress"){
            val title=event.title.ifBlank{"工作流"}
            val key="workflow:${event.itemId.ifBlank{event.eventId.ifBlank{index.toString()}}}"
            val draft=snapshots.getOrPut(key){ActivityDraft(key,title,event.type,event.status).also{result.add(it)}}
            if(event.status.isNotBlank())draft.status=event.status
            draft.events.add(event)
            return@forEachIndexed
        }

        // Native queue snapshots and thinking-level changes are state rows, not tool activity
        if(event.type=="queue.updated"||event.type=="thinking.level")return@forEachIndexed
        if(event.type=="ext.status"||event.type=="ext.widget"||event.type=="ext.editor")return@forEachIndexed

        val bareCall=event.itemId.ifBlank{event.commandId}
        val call=bareCall.ifBlank{event.displayKey.ifBlank{event.eventId.ifBlank{"tool:$index"}}}
        val uniqueTurnForBare=(bucketTurnIds[Triple(curBucket,event.threadId,bareCall)]?.size?:0)<=1
        val key=if(event.turnId.isBlank()){
            if(bareCall.isNotBlank()&&uniqueTurnForBare)(latestToolKeyByCall[event.threadId to bareCall]?:call) else call
        }else event.turnId+":"+call
        if(bareCall.isNotBlank())latestToolKeyByCall[event.threadId to bareCall]=key
        val existingDraft=tools[key]
        val genericTitles=setOf("","输出","执行完成","工具调用","运行命令","执行命令","命令执行")
        fun usableTitle(value:String)=value.takeUnless{it.isBlank()||it in setOf("输出","执行完成","工具调用")}.orEmpty()
        val isResponseEvent=event.type=="tool.output"||event.type=="tool.completed"
        val priorTitle=existingDraft?.events?.mapNotNull{usableTitle(it.title).ifBlank{null}}?.firstOrNull().orEmpty()
        val priorName=existingDraft?.events?.firstOrNull{it.toolName.isNotBlank()}?.toolName.orEmpty()
        val priorCommand=existingDraft?.events?.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&it.command.isNotBlank()}?.command.orEmpty()
        val priorDetail=existingDraft?.events?.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&it.detail.isNotBlank()}?.detail.orEmpty()
        val priorDetails=existingDraft?.events?.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&it.toolDetails.isNotBlank()}?.toolDetails.orEmpty()

        val toolHint=event.toolName.ifBlank{priorName}
        val titleHint=usableTitle(event.title).ifBlank{priorTitle}
        val rawTitle=toolHint.ifBlank{titleHint}.ifBlank{"工具调用"}
        val eventCommand=if(isResponseEvent) "" else event.command
        val eventDetail=if(isResponseEvent) "" else event.detail
        val eventDetails=if(isResponseEvent) "" else event.toolDetails
        val resolvedCommand=eventCommand.ifBlank{priorCommand}
        val commandHint=resolvedCommand.ifBlank{eventDetail}.ifBlank{priorDetail}.ifBlank{eventDetails}.ifBlank{priorDetails}
        val variant=nativeClassifyTool(titleHint.ifBlank{rawTitle},commandHint,event.type,toolHint)
        val semantic=nativeToolSemanticTitle(
            variant,rawTitle,titleHint,event.title,priorTitle,
            eventCommand,priorCommand,eventDetail,priorDetail,eventDetails,priorDetails,
        )
        // Headers use metadata and the existing plain-command summary only.
        // Command headings display only the shell/tool name or human summary; full command stays in details.
        val titleSuffix=if(titleHint.contains(" · ")) titleHint.substringAfter(" · ").trim() else ""
        val summary=if(variant==NativeToolVariant.BASH) event.activitySummary.ifBlank{titleSuffix} else event.activitySummary.ifBlank{event.files.firstOrNull().orEmpty()}.ifBlank{titleSuffix}.ifBlank{
            if(event.type=="tool.started"&&!resolvedCommand.trimStart().startsWith("{")&&!resolvedCommand.trimStart().startsWith("["))
                resolvedCommand.lineSequence().firstOrNull().orEmpty().take(100) else ""
        }

        val visibleTitle=when{
            summary.isNotBlank()&&summary!=semantic->if(semantic=="运行命令")summary else "$semantic · $summary"
            else->semantic
        }

        val draft=tools.getOrPut(key){ActivityDraft(key,visibleTitle,event.type,event.status).also{result.add(it)}}

        if(event.type!="file.changed"){
            if(draft.title in genericTitles&&visibleTitle !in genericTitles){
                draft.title=visibleTitle
            }else if(variant!=NativeToolVariant.BASH&&summary.isNotBlank()&&!draft.title.contains("·")){
                if(draft.title !in genericTitles&&visibleTitle.startsWith("运行命令 ·")){
                    val base=draft.title
                    draft.title=if(base=="运行命令")summary else "$base · $summary"
                }else{
                    draft.title=visibleTitle
                }
            }
        }else if(variant!=NativeToolVariant.BASH&&summary.isNotBlank()&&!draft.title.contains("·")){
            draft.title="${draft.title} · $summary"
        }

        // Lifecycle state deduction across streaming events
        if(event.type=="tool.completed")draft.status=when{
            event.status in setOf("interrupted","cancelled","canceled","aborted","stopped")->"stopped"
            event.status in setOf("error","failed","denied","rejected")||event.exitCode?.let{it!=0}==true->"error"
            else->event.status.ifBlank{"ok"}
        }else if(event.type!="file.changed"&&event.status.isNotBlank()&&draft.status !in setOf("error","ok","stopped"))draft.status=event.status

        if(event.files.isNotEmpty())draft.files=(draft.files+event.files).distinct()
        draft.events.add(event)
    }

    return result.mapNotNull{draft->
        if(draft.type=="reasoning.summary"){
            val body=nativeReasoningText(nativeReasoningBody(draft.events))
            if(body.isNotBlank()){
                draft.title=nativeActivityLabel(nativeReasoningSummary(body,running&&draft===result.lastOrNull())).ifBlank{"思考摘要"}
            }else{
                // 仅签名或空正文不是可显示内容，不保留“思考摘要”占位卡；
                // 详情待回填、事件自带标题或流式末条仍在产出时保留。
                val pending=draft.events.any{it.detailsDeferred}
                val titled=draft.events.any{nativeActivityLabel(it.title).isNotBlank()}
                if(!pending&&!titled&&!(running&&draft===result.lastOrNull()))return@mapNotNull null
            }
        }
        draft.finish()
    }
}
