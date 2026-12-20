package com.localcodex.control

import org.json.JSONObject

internal fun nativeParentQuestion(event:ChatEvent):Boolean {
    if(event.approvalType!="question"||!event.detail.contains("[ask_parent] "))return false
    return runCatching {
        val detail=JSONObject(event.detail)
        if(detail.optString("audience")!="parent"&&event.title!="子代理任务 · 需要你的回答")return false
        val rows=detail.getJSONArray("questions")
        val q=rows.getJSONObject(0)
        rows.length()==1&&!q.optBoolean("isSecret")&&!q.optBoolean("is_secret")&&q.optString("question").startsWith("[ask_parent] ")
    }.getOrDefault(false)
}

internal fun nativeApprovalDetail(detail:String):String {
    val data=runCatching{JSONObject(detail)}.getOrNull()?:return detail
    if(!data.has("mcpElicitation"))return detail
    return data.optString("message").ifBlank{data.optJSONObject("mcpElicitation")?.optString("message").orEmpty()}
}

internal fun nativeAutoApprovalConfirmation(detail:String):Boolean {
    val params=runCatching{JSONObject(detail).optJSONObject("mcpElicitation")}.getOrNull()?:return false
    val schema=params.optJSONObject("requestedSchema")?:return false
    val fields=schema.optJSONObject("properties")?:return false
    return params.optString("mode") in setOf("form","openai/form","openaiForm")&&
        schema.optString("type")=="object"&&fields.length()==0&&(schema.optJSONArray("required")?.length()?:0)==0
}

internal fun nativeResolvedMcpMirrors(rows:List<JSONObject>,threadId:String):Map<String,String> {
    val direct=rows.filter{it.optString("threadId")==threadId&&it.optString("method")=="mcpServer/elicitation/request"&&
        it.optString("status") in setOf("accepted","declined")&&it.optString("turnId").isNotBlank()}
        .associateBy{it.optString("id") to it.optString("turnId")}
    return rows.mapNotNull{row->
        if(row.optString("threadId")!=threadId||row.optString("method")!="mcpServer/elicitation/request"||row.optString("status")!="pending")return@mapNotNull null
        val match=Regex("^mcp-desktop:\\d+:(?:\\d+:)?(.+)$").matchEntire(row.optString("id"))?:return@mapNotNull null
        val turn=row.optString("turnId");if(turn.isBlank())return@mapNotNull null
        val handled=direct["mcp-${match.groupValues[1]}" to turn]?:return@mapNotNull null
        row.optString("id") to handled.optString("status")
    }.toMap()
}

internal fun nativeApprovalKey(threadId:String,id:String)=threadId+"\u0000"+id

internal fun nativeQuestionKey(address:String,certificate:String,threadId:String,id:String)=
    org.json.JSONArray(listOf(address.trimEnd('/'),certificate.lowercase(),threadId,id)).toString()
internal fun nativeAnsweredApproval(event:ChatEvent):String? = event.questionReplyId.takeIf{event.type=="user.message"&&it.isNotBlank()}?.let{if(it.startsWith("desktop-question:")||it.startsWith("question-")||it.startsWith("agent-question-"))it else "desktop-question:$it"}
internal fun nativeApprovalResult(value:String)=when(value){
    "accept","accepted"->"accepted"
    "decline","declined"->"declined"
    "expired"->"expired"
    "answered"->"answered"
    "resolved"->"resolved"
    else->""
}
internal fun nativeApprovalResultLabel(result:String,handled:Boolean,pending:Boolean)=when(result){
    "accepted"->"已批准"
    "declined"->"已拒绝"
    "expired"->"已失效"
    "answered"->"已回答"
    "resolved"->"已处理"
    else->if(pending)"待确认" else if(handled)"已处理" else "结果未记录"
}

internal fun nativeApprovalTimelineEvents(events:List<ChatEvent>,pendingIds:Set<String>,handledIds:Set<String>,
    results:Map<String,String>,autoApprove:Boolean):List<ChatEvent> = events.mapNotNull{event->
    if(event.type!="approval.requested")return@mapNotNull event
    val result=results[nativeApprovalKey(event.threadId,event.approvalId)].orEmpty()
    val actionable=event.approvalId.isNotBlank()&&event.approvalId in pendingIds&&event.approvalId !in handledIds&&result.isEmpty()
    if(event.approvalType=="question"){
        if(actionable)return@mapNotNull event
        val resolvedStatus=result.ifBlank{"answered"}
        return@mapNotNull if(event.status==resolvedStatus)event else event.copy(status=resolvedStatus)
    }
    if(autoApprove&&result in setOf("accepted","resolved"))return@mapNotNull null
    if(actionable){
        val enriched=nativeApprovalDetail(event.detail)
        return@mapNotNull if(enriched==event.detail)event else event.copy(detail=enriched)
    }
    event.copy(type="tool.completed",title="审批记录",
        status=when(result){"accepted","resolved"->"ok";"declined"->"error";"expired"->"cancelled";else->""},
        detail=listOfNotNull(result.takeIf{it.isNotBlank()}?.let{nativeApprovalResultLabel(it,true,false)},nativeApprovalDetail(event.detail).takeIf{it.isNotBlank()}).joinToString("\n"))
}
