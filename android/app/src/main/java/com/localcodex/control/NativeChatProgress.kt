package com.localcodex.control

private val progressBoundaries=setOf("user.message","turn.started","turn.completed")
private val progressResponses=setOf(
    "message.delta","reasoning.summary","tool.started","tool.output","tool.completed",
    "plan.updated","file.changed","diff.updated","context.compaction","approval.requested",
    "workflow.progress","subagent","subagent.progress","subagent.completed","model.changed","error"
)

/** A thread's running badge alone is not evidence that its current turn is waiting. */
internal fun nativeChatProgressLabel(
    events:List<ChatEvent>,threadId:String,running:Boolean,loadingHistory:Boolean,
    submitting:Boolean=false,submissionStage:String="",
):String? {
    if(loadingHistory)return null
    val conversation=events.filter{it.threadId==threadId}
    if(submitting)return submissionStage.ifBlank{"正在确认发送"}
    if(!running)return null
    val boundary=conversation.indexOfLast{it.type in progressBoundaries}
    if(boundary<0||conversation[boundary].type=="turn.completed")return null
    val turnId=conversation[boundary].turnId
    // Once a response exists, the response or operation owns the progress display.
    if(conversation.withIndex().any{(index,event)->
        (index>boundary||turnId.isNotBlank()&&event.turnId==turnId)&&
            (event.type in progressResponses||event.type=="turn.completed")
    })return null
    // 「等待回复」不再单独占一行：消息流末尾的运行计时行（本轮已运行…）已经
    // 表达同样的状态，两者同时出现只会重复。
    return null
}

/**
 * A thread's status flag can settle to idle while a tool row is still visibly
 * executing (a long quiet command outruns the native streaming heuristics), and
 * the composer then hides the only stop control. A tail that ends in a running
 * activity — with no turn boundary after it — is still an interruptible turn.
 */
internal fun nativeStuckRunning(events:List<ChatEvent>):Boolean{
    val indicators=setOf("tool.started","tool.output","plan.updated","workflow.progress","subagent.started")
    for(event in events.asReversed()){
        if(event.type=="turn.completed")return false
        if(event.status=="running"&&event.type in indicators)return true
    }
    return false
}

internal fun nativeAgyRunningTaskCount(events:List<ChatEvent>,threadId:String,running:Boolean):Int{
    if(!running||!threadId.startsWith("antigravity-"))return 0
    val seen=mutableSetOf<String>()
    var count=0
    for(event in events.asReversed()){
        if(event.threadId!=threadId)continue
        if(event.type in progressBoundaries)break
        if(event.type!="tool.started"&&event.type!="tool.completed")continue
        if(event.itemId.isBlank()||!seen.add(event.itemId))continue
        if(event.type=="tool.started"&&event.status=="running"&&event.toolName=="run_command")count++
    }
    return count
}
