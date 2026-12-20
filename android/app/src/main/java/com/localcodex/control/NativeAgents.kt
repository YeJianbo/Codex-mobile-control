package com.localcodex.control

fun nativeAgent(model:String):String=when{model.startsWith("antigravity::desktop/")->"agy-desktop";model.startsWith("antigravity::acp/")->"antigravity";else->model.substringBefore("::","codex").takeIf{it in nativeHarnesses}?:"codex"}
internal val nativeHarnesses=listOf("codex","claude","antigravity","agy-desktop","grok","deepseek","hermes","opencode","zcode","pi","commandcode","acp")
fun nativeModelCatalogOrDefaults(models:List<NativeModel>):List<NativeModel> = models.ifEmpty {
    nativeHarnesses.map { agent ->
        NativeModel(if(agent=="codex")"" else "$agent::default","默认模型",emptyList(),"",available=false,unavailableReason="尚未获取模型目录，请重新检查连接")
    }
}
fun nativeThreadAgent(id:String):String=id.substringBefore('-').takeIf{it in nativeHarnesses}?:"codex"
fun nativeThreadAgent(thread:ThreadRecord):String=thread.harness.ifBlank{nativeThreadAgent(thread.id)}
internal fun nativeIsAgy(harness:String)=harness=="antigravity"||harness=="agy-desktop"
// AGY thread ids share the same prefix even though CLI and desktop are separate
// channels. An id missing from the target channel's cached list must not be
// reopened after refresh: it may belong to the other AGY channel.
internal fun nativePendingWorkspaceThreadId(harness:String,savedThreadId:String)=if(nativeIsAgy(harness))"" else savedThreadId
// Sidebar snapshots written before the channel split have no harness field.
// Such an AGY row cannot establish CLI versus desktop ownership; the live
// server response must classify it before the client opens the conversation.
internal fun nativeThreadBelongsToHarness(thread:ThreadRecord,harness:String):Boolean{
    if(nativeIsAgy(harness))return thread.harness==harness
    return nativeThreadAgent(thread)==harness
}
internal fun nativeModelBelongsToHarness(model:NativeModel,harness:String,boundModel:String=""):Boolean=when(harness){
    // Show the transport-specific catalog only for existing explicit ACP sessions.
    "antigravity"->model.harness=="antigravity"&&model.id.startsWith("antigravity::")&&!model.id.startsWith("antigravity::desktop/")&&
        model.id.startsWith("antigravity::acp/")==boundModel.startsWith("antigravity::acp/")
    "agy-desktop"->model.harness=="agy-desktop"&&model.id.startsWith("antigravity::desktop/")
    else->model.harness==harness
}
fun nativeAgentName(agent:String):String=when(agent){"claude"->"Claude Code";"antigravity"->"Antigravity Cli";"agy-desktop"->"Antigravity";"grok"->"Grok Build";"deepseek"->"DeepSeek Harness";"hermes"->"Hermes";"opencode"->"OpenCode";"zcode"->"ZCode";"pi"->"Pi";"commandcode"->"Command Code";"acp"->"自定义 ACP";else->"Codex"}

internal fun nativeModelProviderId(model:NativeModel):String=model.providerId.ifBlank{
    if(model.harness=="opencode")model.id.substringAfter("::").substringBefore('/',"")
    else if(model.harness=="deepseek"){
        val raw=model.id.substringAfter("::")
        if(raw.startsWith("[\"")&&raw.contains("\",\""))raw.removePrefix("[\"").substringBefore("\",\"") else ""
    }else ""
}
internal fun nativeModelProviderLabel(model:NativeModel):String {
    model.providerName.trim().takeIf{it.isNotBlank()}?.let{return it}
    nativeModelProviderId(model).trim().takeIf{it.isNotBlank()}?.let{return it}
    val label=model.name.ifBlank{model.shortName}.trim()
    val harness=nativeAgentName(model.harness)
    val withoutHarness=label.removePrefix(harness+" · ").trim()
    for(separator in listOf(" / "," · ")){
        val index=withoutHarness.indexOf(separator)
        if(index<=0)continue
        val provider=withoutHarness.substring(0,index).trim()
        if(provider.isNotBlank()&&!provider.equals(harness,true))return provider
    }
    return ""
}
internal fun nativeModelRouteHints(models:List<NativeModel>):Map<String,String> = models
    .distinctBy{it.id}.groupBy{Triple(it.harness,nativeModelProviderId(it),nativeModelDisplayName(it).lowercase())}
    .values.filter{it.size>1}.flatMap{rows->
        val tails=rows.associateWith{it.id.substringAfter("::").substringAfterLast('/')}
        val counts=tails.values.groupingBy{it.lowercase()}.eachCount()
        rows.map{row->
            val tail=tails.getValue(row)
            // When two aliases share the same tail, show the full id so the
            // provider namespace still tells them apart.
            row.id to if((counts[tail.lowercase()]?:0)==1) tail else row.id
        }
    }.toMap()
internal data class NativeModelGroup(val id:String,val name:String,val models:List<NativeModel>)
internal fun nativeModelGroupKey(model:NativeModel)=nativeModelProviderId(model).ifBlank{model.providerName.trim()}
internal fun nativeModelGroups(models:List<NativeModel>):List<NativeModelGroup>{
    if(models.none{nativeModelGroupKey(it).isNotBlank()})return if(models.isEmpty())emptyList() else listOf(NativeModelGroup("","",models))
    return models.groupBy{nativeModelGroupKey(it)}.map{(provider,rows)->
        val legacyName=rows.firstOrNull()?.takeIf{it.id.substringAfter("::").contains('/')}?.name?.substringAfter(" · ")?.takeIf{it.contains('/')}?.substringBefore('/')
        NativeModelGroup(provider,rows.firstNotNullOfOrNull{it.providerName.takeIf{it.isNotBlank()}}?:legacyName?:provider.ifBlank{"默认模型"},rows)
    }
}
internal fun nativeModelVisibleInPicker(id:String,selectedId:String,hidden:(String)->Boolean)=id==selectedId||!hidden(id)
internal fun nativeOpenCodeSelection(models:List<NativeModel>,preferred:String,previous:List<NativeModel> = emptyList()):NativeModel? {
    if(!preferred.startsWith("opencode::"))return models.firstOrNull{it.id=="opencode::default"&&it.available}
    return models.find{it.id==preferred}?: (previous.find{it.id==preferred}?:NativeModel(preferred,preferred.substringAfter("::"),emptyList(),"",shortName=preferred.substringAfter("::").substringAfter('/')))
        .copy(available=false,unavailableReason="所选 OpenCode 模型已不在当前可用目录，请重新选择")
}
internal fun nativeModelsWithSelection(models:List<NativeModel>,selected:NativeModel?):List<NativeModel> =
    if(selected!=null&&selected.id.startsWith("opencode::")&&models.none{it.id==selected.id})models+selected else models
internal fun nativeModelSelectionError(agent:String,id:String,models:List<NativeModel>):String = when{
    agent!="opencode"->""
    id.isBlank()->"请选择 OpenCode 模型"
    models.any{it.id==id&&it.available}->""
    else->models.find{it.id==id}?.unavailableReason?.takeIf{it.isNotBlank()}?:"所选 OpenCode 模型已不在当前可用目录，请重新选择"
}

internal fun nativeReadOnlyThreadId(id:String)=id.startsWith("cloud-snapshot:")||id.startsWith("cloud:")
internal fun nativeTaskDefaultEffort(id:String,fallback:String)=fallback

private val nativeEffortOrder=listOf("disabled","disable","off","none","minimal","low","medium","high","xhigh","max","ultra","enabled","enable","thinking","default","__default")
internal fun nativeOrderedEfforts(efforts:List<String>)=efforts.distinct().sortedBy{nativeEffortOrder.indexOf(it.lowercase()).takeIf{rank->rank>=0}?:Int.MAX_VALUE}
// Levels that switch thinking off or fall back to model defaults never count as the strongest tier.
private val nativeClosedEfforts=setOf("off","disabled","disable","none","default","__default")
internal fun nativeTopEffort(efforts:List<String>):String?=nativeOrderedEfforts(efforts)
    .lastOrNull{it.lowercase() !in nativeClosedEfforts}
// The level shown with the Ultra treatment: literal "ultra" everywhere, and for Pi
// the model's real highest declared tier (ECNU tops out at "max", not "ultra").
internal fun nativeUltraEffortLevel(model:NativeModel?,efforts:List<String>):String?=when{
    "ultra" in efforts -> "ultra"
    model?.harness=="pi" -> nativeTopEffort(efforts)
    else -> null
}
internal const val nativeEffortCacheTtlMs=5*60*1000L
internal fun nativeEffortCacheFresh(checkedAt:Long,now:Long)=checkedAt>0&&now>=checkedAt&&now-checkedAt<nativeEffortCacheTtlMs

internal fun nativeBackendAvailable(agent:String,models:List<NativeModel>,backends:List<NativeBackend>):Boolean=
    backends.find{it.agent==agent}?.available?:models.any{it.harness==agent&&it.available}
internal fun nativeBackendReason(agent:String,models:List<NativeModel>,backends:List<NativeBackend>):String=
    backends.find{it.agent==agent}?.reason?.takeIf{it.isNotBlank()}?:models.find{it.harness==agent&&!it.available}?.unavailableReason?.takeIf{it.isNotBlank()}?:if(nativeBackendAvailable(agent,models,backends))"" else "未检测到可用 CLI"
internal fun nativeBackendStatusLabel(reason:String):String=when{
    reason.contains("公网")->"公网不支持"
    Regex("sign in|log in|not logged|登录|授权",RegexOption.IGNORE_CASE).containsMatchIn(reason)->"需要登录"
    Regex("网络|超时|模型目录|连接|timeout|network",RegexOption.IGNORE_CASE).containsMatchIn(reason)->"连接或模型目录异常"
    else->"不可用"
}
internal fun nativeBackendCanStart(agent:String,backends:List<NativeBackend>):Boolean=
    backends.find{it.agent==agent}?.canStart==true
internal fun nativePlanAvailable(agent:String,backends:List<NativeBackend>):Boolean=
    backends.find{it.agent==agent}?.supportsPlanMode?: (agent in setOf("codex","claude","antigravity"))
internal fun nativeSnapshotStatus(status:String)=when(status){"running"->"进行中";"completed"->"已完成";"error"->"错误";"interrupted"->"已中断";else->"未知"}
