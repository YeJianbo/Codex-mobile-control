@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.material.*
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

/** Quota panels name the runtime channel, not a vendor inferred from the model. */
internal fun usageHarnessLabel(harness:String):String=when(harness){
    "agy-desktop"->"Antigravity Desktop"
    "antigravity"->"Antigravity CLI"
    else->nativeAgentName(harness)
}

internal fun NativeState.contextCapacity():Long? =
    usage?.optJSONObject("tokens")?.optLong("contextWindow")?.takeIf{it>0 && threadId.isNotBlank()}
        ?: models.find{it.id==model && it.harness==harness}?.contextWindow

@Composable internal fun NativeSessionOverview(state:NativeState,canCompact:Boolean,onCompact:()->Unit){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.65f)
    val tokens=state.usage?.optJSONObject("tokens")
    val used=tokens?.takeUnless{it.isNull("context")}?.optLong("context")?:tokens?.takeUnless{it.isNull("last")}?.optLong("last")
    val capacity=state.contextCapacity()
    val thread=state.threads.find{it.id==state.threadId}
    val compacting=remember(state.events,state.threadId){nativeCompactionRunning(state.events,state.threadId)}
    var details by rememberSaveable(state.threadId){mutableStateOf(false)}
    DashboardCard(modifier=Modifier.testTag("sessionContextSection")){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
            Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)){
                Text(if(tokens?.optString("contextState")=="estimated")"上下文占用（估算）" else "上下文占用",fontSize=12.sp,color=muted)
                Row(verticalAlignment=Alignment.Bottom){
                    Text(if(used!=null&&capacity!=null)"${nativeContextCount(used)} / ${nativeContextCount(capacity)}"
                        else if(used!=null)"${nativeContextCount(used)}"
                        else if(capacity!=null)"— / ${nativeContextCount(capacity)}"
                        else if(state.usageLoading)"正在读取…" else "暂无记录",fontSize=22.sp,fontWeight=FontWeight.SemiBold)
                    if(used!=null||capacity!=null)Text(" Token",Modifier.padding(start=4.dp,bottom=3.dp),fontSize=11.sp,color=muted)
                }
            }
            if(nativeCompactAvailable(state.harness,state.backends))IconButton(onClick=onCompact,enabled=canCompact&&!compacting){Icon(painterResource(R.drawable.ic_lucide_minimize_2),"压缩上下文",Modifier.size(19.dp),tint=muted)}
        }
        if(compacting)StatusPulseText("正在压缩上下文",true,Modifier.testTag("sessionCompactionRunning"))
        if(used!=null&&capacity!=null)LinearProgressIndicator((used.toDouble()/capacity).toFloat().coerceIn(0f,1f),Modifier.fillMaxWidth().height(5.dp),color=MaterialTheme.colors.primary,backgroundColor=muted.copy(alpha=.1f))
        // AGY 桌面上下文拆分；缺失项不显示，0 照常显示。
        val contextBreakdown=tokens?.optJSONObject("contextBreakdown")
        val split=contextBreakdown?.let{breakdown->
            listOf("instructionsAndTools" to "指令和工具","conversation" to "对话","free" to "剩余")
                .mapNotNull{(key,label)->if(breakdown.has(key)&&!breakdown.isNull(key))Triple(key,label,breakdown.optLong(key)) else null}
        }.orEmpty()
        if(split.isNotEmpty())FlowRow(Modifier.fillMaxWidth().testTag("sessionContextBreakdown"),horizontalArrangement=Arrangement.spacedBy(16.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
            split.forEach{(key,label,value)->Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
                Text(nativeContextCount(value),Modifier.testTag("contextBreakdown:$key"),fontSize=14.sp,fontWeight=FontWeight.Medium)
                Text(label,fontSize=10.sp,color=muted,maxLines=1)
            }}
        }
        if(tokens?.optString("contextState")=="awaiting_usage")Text("压缩后统计待更新",fontSize=12.sp,color=muted)
        if(state.usageError.isNotBlank())Text(state.usageError,fontSize=12.sp,color=MaterialTheme.colors.error)
        Divider(color=muted.copy(alpha=.12f))
        NativeSessionUsage(tokens,state.usage?.optJSONObject("speed"))
        TextButton(onClick={details=!details},modifier=Modifier.testTag("sessionDetailsToggle")){
            Text(if(details)"收起详细信息" else "详细信息",fontSize=12.sp)
            Icon(painterResource(if(details)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_right),null,Modifier.padding(start=4.dp).size(14.dp))
        }
        AnimatedVisibility(details){SelectionContainer{Column(Modifier.testTag("sessionDetails"),verticalArrangement=Arrangement.spacedBy(10.dp)){
            Text(listOf(state.model,effortName(state.effort)).filter{it.isNotBlank()}.joinToString(" · "),fontSize=12.sp,color=muted)
            NativeSessionUsageDetails(tokens)
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Text("ID",Modifier.padding(end=8.dp).testTag("sessionContextIdLabel"),fontSize=12.sp,color=muted)
                NativeSessionId(state.threadId,Modifier.weight(1f))
            }
            Text("目录",fontSize=12.sp,color=muted)
            Text(nativeDisplayPath(thread?.projectPath?:state.projects.find{it.id==state.projectId}?.path?:"未选择项目"),fontSize=12.sp,lineHeight=18.sp)
        }}}
    }
}

// A hit rate is only meaningful against the prompt total: cache reads are
// counted inside input, so anything above 100% is stale or mismatched data.
// Showing a dash beats a 1221% figure that cannot be explained.
internal fun nativeSessionCacheHit(tokens:JSONObject?):String{
    if(tokens==null||tokens.isNull("input")||tokens.isNull("cached"))return "—"
    val input=tokens.optLong("input");val cached=tokens.optLong("cached")
    if(input<=0||cached<0||cached>input)return "—"
    return String.format(java.util.Locale.ROOT,"%.1f%%",cached.toDouble()/input*100)
}

@Composable internal fun NativeSessionUsage(tokens:JSONObject?,speed:JSONObject?=null){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.65f)
    Column(Modifier.fillMaxWidth().testTag("sessionUsageSection"),verticalArrangement=Arrangement.spacedBy(12.dp)){
        Text("本会话用量",fontSize=14.sp,fontWeight=FontWeight.Medium)
        if(tokens==null)Text("暂无 Token 记录",fontSize=13.sp,color=muted)
        else{
            val subagents=tokens.optJSONObject("subagents")
            FlowRow(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(24.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
                Column(verticalArrangement=Arrangement.spacedBy(3.dp)){
                    Text("总 Token",fontSize=11.sp,color=muted,maxLines=1)
                    Row(verticalAlignment=Alignment.Bottom){
                        Text(if(tokens.isNull("total"))"—" else nativeTokenCount(tokens.optLong("total")),Modifier.testTag("usageToken:total"),fontSize=24.sp,fontWeight=FontWeight.SemiBold)
                        Text(" Token",Modifier.padding(start=3.dp,bottom=3.dp),fontSize=10.sp,color=muted)
                    }
                }
                Column(verticalArrangement=Arrangement.spacedBy(3.dp)){
                    Text("缓存命中率",fontSize=11.sp,color=muted,maxLines=1)
                    Text(nativeSessionCacheHit(tokens),Modifier.testTag("usageToken:hit"),fontSize=20.sp,fontWeight=FontWeight.SemiBold)
                }
            }
            if((subagents?.optInt("count")?:0)>0){
                val deleted = subagents?.optJSONObject("deleted")
                listOfNotNull("主会话" to tokens.optJSONObject("self"),"子代理（${subagents?.optInt("count")}）" to subagents,
                    deleted?.let { "其中已删除子代理（${it.optInt("count")}）" to it }
                ).forEach{(label,usage)->
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)){
                        Text(label,Modifier.weight(1f),fontSize=11.sp,color=muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                        Text(if(usage==null||usage.isNull("total"))"—" else nativeTokenCount(usage.optLong("total")),fontSize=12.sp,fontWeight=FontWeight.Medium)
                    }
                }
            }
            FlowRow(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(16.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
                UsageTokenMetric("输入",tokens,"input",Modifier.widthIn(min=92.dp))
                UsageTokenMetric("输出",tokens,"output",Modifier.widthIn(min=92.dp))
                UsageTokenMetric("缓存读取",tokens,"cached",Modifier.widthIn(min=92.dp))
            }
            val rate=speed?.optDouble("averageTPS",Double.NaN)?.takeIf{it.isFinite()&&it>=0}
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)){
                Text(if(speed?.optBoolean("estimated")==true)"平均输出速度（估算）" else "平均输出速度",Modifier.weight(1f),fontSize=11.sp,color=muted,maxLines=2,overflow=TextOverflow.Ellipsis)
                Text(rate?.let{String.format(java.util.Locale.ROOT,"%.1f token/s",it)}?:"—",Modifier.testTag("usageToken:speed"),fontSize=14.sp,fontWeight=FontWeight.Medium)
            }
            if(tokens.optBoolean("partial"))Text("部分用量尚未报告，当前显示已记录合计",fontSize=11.sp,color=muted)
        }
    }
}

@Composable private fun UsageTokenMetric(label:String,tokens:JSONObject,key:String,modifier:Modifier=Modifier){
    Column(modifier,verticalArrangement=Arrangement.spacedBy(3.dp)){
        Row(verticalAlignment=Alignment.Bottom){
            Text(if(tokens.isNull(key))"—" else nativeTokenCount(tokens.optLong(key)),Modifier.testTag("usageToken:$key"),fontSize=14.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
            Text(" Token",Modifier.padding(start=2.dp,bottom=1.dp),fontSize=9.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f),maxLines=1)
        }
        Text(label,fontSize=10.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f),maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}

@Composable private fun NativeSessionUsageDetails(tokens:JSONObject?){
    if(tokens==null)return
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.65f)
    listOf("last" to "最近一次请求","reasoning" to "推理输出").forEach{(key,label)->
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
            Text(label,Modifier.weight(1f),fontSize=12.sp,color=muted)
            Text(if(tokens.isNull(key))"—" else nativeTokenCount(tokens.optLong(key)),Modifier.testTag("usageToken:$key"),fontSize=13.sp)
        }
    }
    val children=tokens.optJSONObject("subagents")?.optJSONArray("threads")
    if(children!=null)for(index in 0 until children.length()){
        val child=children.optJSONObject(index)?:continue
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
            Text(child.optString("name","子代理"),Modifier.weight(1f),fontSize=12.sp,color=muted)
            Text(if(child.isNull("total"))"—" else nativeTokenCount(child.optLong("total")),fontSize=13.sp)
        }
    }
    Text("缓存计入输入，推理计入输出；累计量包含压缩前的请求。",fontSize=11.sp,color=muted)
}
