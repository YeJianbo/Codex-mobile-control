package com.localcodex.control

import org.json.JSONObject
import org.json.JSONArray

internal fun nativeInternalNotificationText(text:String):Boolean {
    val wrapper=Regex("<subagent_notification>\\s*([\\s\\S]*?)\\s*</subagent_notification>")
    val matches=wrapper.findAll(text).toList()
    if(matches.isEmpty()||text.replace(wrapper,"").isNotBlank())return false
    return matches.all{match->
        val data=runCatching{JSONObject(match.groupValues[1])}.getOrNull()?:return@all false
        val agent=data.optString("agent_id").ifBlank{data.optString("agent_path")}
        val status=data.optJSONObject("status")?:return@all false
        agent.isNotBlank()&&listOf("completed","errored","error","interrupted","shutdown").any{status.opt(it) is String}
    }
}

internal fun JSONArray.toNativeQueueList():List<NativeQueued> = (0 until length()).map{getJSONObject(it)}
    .filterNot{nativeInternalNotificationText(it.optString("text"))}.map{it.toNativeQueued()}

internal fun nativeQueueTextIncluded(draft:String,text:String):Boolean = text.isBlank()||draft.trim()==text.trim()||draft.startsWith(text+"\n\n")
internal fun nativeQueueRestoredText(draft:String,text:String):String = if(nativeQueueTextIncluded(draft,text))draft else listOf(text,draft).filter{it.isNotBlank()}.joinToString("\n\n")

internal fun JSONObject.toNativeQueued()=NativeQueued(getString("id"),optString("text"),optString("status","queued"),optString("error"),optBoolean("canSteer"),
    optJSONArray("images")?.let{rows->(0 until rows.length()).map{rows.getJSONObject(it).let{row->NativeImage(row.getString("id"),row.optString("name"))}}}.orEmpty(),
    optJSONArray("files")?.let{rows->(0 until rows.length()).map{rows.getJSONObject(it).let{row->NativeUploadedFile(row.getString("id"),row.optString("name"),row.optString("mime"),row.optLong("size"))}}}.orEmpty())
