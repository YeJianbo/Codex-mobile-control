package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val requestSources=listOf("all" to "全部来源","codex" to "Codex","router" to "网关请求","agy" to "Antigravity","claude" to "Claude Code","zcode" to "ZCode","grok" to "Grok","hermes" to "Hermes","deepseek" to "DeepSeek","opencode" to "OpenCode","pi" to "Pi","research" to "自动科研 Agent")
private val requestProtocols=listOf("all" to "全部协议","response" to "Responses","anthropic" to "Anthropic","completion" to "Completions","gemini" to "Gemini")
private fun requestProtocolLabel(value:String)=requestProtocols.find{it.first==value}?.second?.takeIf{value!="all"}.orEmpty()
private fun JSONObject.requestModelOptions():List<Pair<String,String>>{
    val array=optJSONArray("modelOptions")?:return emptyList()
    return (0 until array.length()).mapNotNull{index->
        val option=array.optJSONObject(index)?:return@mapNotNull null
        val value=option.optString("value").takeUnless{it.isBlank()||it=="null"}?:return@mapNotNull null
        value to (option.optString("label").takeUnless{it.isBlank()||it=="null"}?:value.substringAfterLast("::"))
    }.distinctBy{it.first}
}
private fun JSONObject.requestNumber(key:String):Double?=if(isNull(key))null else optDouble(key,Double.NaN).takeIf{it.isFinite()&&it>=0}
private fun requestNumber(value:Double?)=value?.let{nativeTokenCount(it.toLong())}?:"—"
private fun requestSeconds(value:Double?)=value?.let{String.format(Locale.ROOT,"%.2f 秒",it/1000)}?:"—"
private fun requestTier(value:String)=when(value){"fast","priority"->"Fast";"standard","default"->"标准";"ultrafast"->"Ultrafast";"","null"->"";else->value}
private fun requestTiming(row:JSONObject)=when(row.optString("timingBasis")){
    "visible-text-estimate"->"Token 数按 o200k_base 对可见文本编码估算；时长累计对应输出片段"
    "model-output-estimate"->"输出 Token 数来自响应记录并含推理；时长累计模型输出片段"
    "native-recorded"->"耗时来自 Harness 原生记录"
    "request-observed"->"网关从发送请求计时到完整响应"
    "not-recorded"->"来源记录未包含计时"
    else->"输出 Token 数除以完整响应耗时"
}
private fun requestSpeedLabel(row:JSONObject)=when(row.optString("timingBasis")){
    "visible-text-estimate"->"可见文本 Token/s"
    "model-output-estimate"->"含推理输出 Token/s"
    "native-recorded"->"原生记录 Token/s"
    else->"全程 Token/s"
}
private fun requestDurationLabel(row:JSONObject)=when(row.optString("timingBasis")){
    "visible-text-estimate"->"可见文本输出时长"
    "model-output-estimate"->"模型输出时长（含推理）"
    "native-recorded"->"原生记录耗时"
    "request-observed"->"完整响应耗时"
    "not-recorded"->""
    else->"完整响应耗时"
}
private fun requestCostBasis(cost:JSONObject?)=when{
    cost?.optBoolean("free")==true->"费用：供应商标注免费"
    else->when(cost?.optString("basis")){
    "subscription_included"->"费用：套餐内计量"
    "provider_reported","reported"->"费用：供应商报告的实报金额"
    "native"->"费用：Harness 原生金额"
    "native_estimate"->"费用：Harness 提供的金额估算"
    "reference"->"费用：按模型参考单价折算"
    "official_reference"->"费用：按官方参考单价折算"
    else->if(cost?.requestNumber("usd")!=null)"费用：按参考单价估算" else "费用：未计价"}
    }
private fun requestSpeedUnavailable(row:JSONObject):String{
    row.optString("speedUnavailableReason").takeUnless{it.isBlank()||it=="null"}?.let{return it}
    val hasTokens=row.requestNumber("speedTokens")!=null||row.requestNumber("outputTokens")!=null
    val hasDuration=row.requestNumber("durationMs")!=null
    return when{
        !hasTokens&&!hasDuration->"来源记录未提供输出 Token 数和耗时"
        !hasTokens->"来源记录未提供输出 Token 数"
        else->row.optString("timingUnavailableReason").takeUnless{it.isBlank()||it=="null"}?:"来源记录未提供耗时"
    }
}
private fun requestMoney(cost:JSONObject?):String{
    if(cost?.optString("basis")=="subscription_included")return "套餐内"
    if(cost?.optBoolean("free")==true)return "免费"
    val value=cost?.requestNumber("usd")?:return "—"
    // Free tiers report exactly zero; showing $0.000000 is noise, not a price.
    if(value==0.0)return "免费"
    return "$"+String.format(Locale.ROOT,if(value<.01)"%.6f" else "%.4f",value)
}
private fun requestProviderLabel(row:JSONObject):String{
    row.optString("providerName").takeUnless{it.isBlank()||it=="null"}?.let{return it}
    val provider=row.optString("provider").takeUnless{it.isBlank()||it=="null"}
    if(provider!=null){
        if(provider.startsWith("local_"))return "本地网关"
        return when(provider.lowercase()){"openai"->"OpenAI";"anthropic"->"Anthropic";"google"->"Google";"deepseek"->"DeepSeek";"xai"->"xAI";else->provider}
    }
    return when(row.optString("source")){"codex"->"OpenAI";"agy"->"Google";"claude"->"Anthropic";"zcode"->"ZCode";"grok"->"xAI";"hermes"->"Hermes";"deepseek"->"DeepSeek";"opencode"->"OpenCode";"pi"->"Pi";"research"->"自动科研 Agent";"router"->"网关";else->""}
}
private fun requestModelLabel(row:JSONObject):String{
    val raw=row.optString("model").takeUnless{it.isBlank()||it=="null"}?:"—"
    val harness=when(row.optString("source")){"router"->"codex";"agy"->"antigravity";else->row.optString("source")}
    return nativeCompactModelName(raw,harness).split(" · ").joinToString(" · "){it.substringAfter("::").trim()}
}

@Composable internal fun NativeRequestRecords(
    vm:NativeViewModel,back:()->Unit,threadId:String="",threadTitle:String="",
    tabs:@Composable ()->Unit={},
){
    // A thread page is scoped by the gateway from threadId alone. The global
    // page keeps its old filters, range default and all-time availability.
    val scoped=threadId.isNotBlank()
    val scopedSupported=!scoped||"thread-request-records" in vm.state.capabilities
    var range by rememberSaveable(threadId){mutableStateOf(if(scoped)"all" else "week")}
    var source by rememberSaveable{mutableStateOf("all")}
    var purpose by rememberSaveable{mutableStateOf("all")}
    var protocol by rememberSaveable{mutableStateOf("all")}
    var pricing by rememberSaveable{mutableStateOf("codex")}
    var modelDraft by rememberSaveable{mutableStateOf("")}
    var model by rememberSaveable{mutableStateOf("")}
    var cursors by rememberSaveable(threadId){mutableStateOf(listOf(""))}
    var data by remember(vm,vm.state.address,threadId){mutableStateOf<JSONObject?>(null)}
    var rangeSummary by remember(vm,vm.state.address,threadId,range){mutableStateOf<JSONObject?>(null)}
    var error by remember{mutableStateOf("")}
    var loading by remember{mutableStateOf(false)}
    var revision by remember{mutableIntStateOf(0)}
    val owner=LocalLifecycleOwner.current
    var foreground by remember(owner){mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))}
    DisposableEffect(owner){val observer=LifecycleEventObserver{_,_->foreground=owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)};owner.lifecycle.addObserver(observer);onDispose{owner.lifecycle.removeObserver(observer)}}
    val connected=vm.state.connected
    val active=LocalManagementPageActive.current
    val route=remember(range,source,purpose,protocol,pricing,model,cursors,scoped,threadId){
        val builder=android.net.Uri.Builder().appendQueryParameter("range",range).appendQueryParameter("cursor",cursors.last())
        if(scoped)builder.appendQueryParameter("threadId",threadId)
        else builder.appendQueryParameter("source",source).appendQueryParameter("purpose",purpose).appendQueryParameter("protocol",protocol)
            .appendQueryParameter("pricing",pricing).appendQueryParameter("model",model.ifBlank{"all"})
        "/api/mobile-management/statistics/requests?"+builder.build().encodedQuery
    }
    LaunchedEffect(vm,vm.state.address,connected,active,foreground,route,revision,scopedSupported){
        if(!connected||!active||!foreground){loading=false;return@LaunchedEffect}
        if(!scopedSupported){loading=false;data=null;rangeSummary=null;error="";return@LaunchedEffect}
        loading=true;error=""
        try{
            do{
                val response=vm.managementRequest(route);data=response
                if(scoped)rangeSummary=response.optJSONObject("rangeSummary")
                if(!response.optBoolean("refreshing"))break
                delay(5000)
            }while(true)
        }catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:"请求记录读取失败"}finally{loading=false}
    }
    fun reset(){cursors=listOf("");data=null}
    fun search(){model=modelDraft.trim();reset();revision++}
    val modelOptions=remember(data){data?.requestModelOptions().orEmpty()}
    val modelOptionsTruncated=remember(data){data?.optBoolean("modelOptionsTruncated")==true}
    val rows=data?.optJSONArray("rows")?.let{array->(0 until array.length()).mapNotNull{array.optJSONObject(it)}}.orEmpty()
    val scroll=rememberNativeManagementListState()
    LaunchedEffect(cursors.last(),threadId){scroll.scrollToItem(0)}
    NativeManagementPage(if(scoped)"会话请求记录" else "详细统计",if(scoped)threadTitle else "",back,actions={ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新",{revision++},enabled=connected&&!loading&&scopedSupported)}){
        LazyColumn(Modifier.weight(1f).fillMaxWidth().testTag("requestRecords"),state=scroll,contentPadding=nativeManagementPadding(PaddingValues(16.dp)),verticalArrangement=Arrangement.spacedBy(10.dp)){
            if(!scoped)item{tabs()}
            if(scoped&&!scopedSupported){
                item{Text("电脑网关需要更新后才能查看会话请求记录",color=MaterialTheme.colors.error,fontSize=13.sp)}
            }else{
            item{StatisticsTabStrip(
                if(scoped)listOf("today" to "今天","yesterday" to "昨天","week" to "本周","month" to "本月","year" to "今年","all" to "全部")
                else listOf("today" to "今天","yesterday" to "昨天","week" to "本周","month" to "本月","year" to "今年"),
                range,{range=it;reset()})}
            if(scoped)rangeSummary?.let{summary->item{RequestRangeSummaryCard(summary)}}
            if(!scoped){
            item{Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                StatisticsPicker("来源",source,requestSources,{source=it;reset()},Modifier.weight(1f),connected)
                StatisticsPicker("请求类型",purpose,listOf("all" to "全部请求","normal" to "日常","compact" to "压缩","branch-summary" to "分支摘要","warmup" to "预热","test" to "测试"),{purpose=it;reset()},Modifier.weight(1f),connected)
            }}
            item{Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                RequestModelPicker(model,modelOptions,modelOptionsTruncated,connected,{value->model=value;modelDraft=value;reset();revision++},Modifier.weight(1f))
                StatisticsPicker("协议",protocol,requestProtocols,{protocol=it;reset();revision++},Modifier.weight(1f),connected)
            }}
            item{OutlinedTextField(modelDraft,{modelDraft=it.take(300)},Modifier.fillMaxWidth(),label={Text("模型 ID")},placeholder={Text("留空查看全部模型")},singleLine=true,
                keyboardOptions=KeyboardOptions(imeAction=ImeAction.Search),keyboardActions=KeyboardActions(onSearch={search()}),
                trailingIcon={IconButton(onClick={search()},enabled=connected&&!loading){ModernIcon(R.drawable.ic_lucide_search,"查询模型",Modifier.size(18.dp))}})}
            item{Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Row(Modifier.weight(1f),verticalAlignment=Alignment.CenterVertically){
                    Text("请求记录",fontWeight=FontWeight.SemiBold)
                    Box(Modifier.padding(start=8.dp).width(76.dp).height(20.dp),contentAlignment=Alignment.CenterStart){if(loading)NativeRunningTitle("正在读取",rememberNativeRunningPulse(true),fontSize=11.sp)}
                }
                if(source in listOf("all","codex","router"))StatisticsPicker("计价",pricing,listOf("codex" to "Codex","api" to "API 参考价"),{pricing=it;cursors=listOf("")},Modifier.width(128.dp),connected)
            }}
            }else item{Row(Modifier.fillMaxWidth().heightIn(min=20.dp),verticalAlignment=Alignment.CenterVertically){
                Text("本会话",Modifier.weight(1f),fontWeight=FontWeight.SemiBold)
                Box(Modifier.width(76.dp).height(20.dp),contentAlignment=Alignment.CenterStart){if(loading)NativeRunningTitle("正在读取",rememberNativeRunningPulse(true),fontSize=11.sp)}
            }}
            if(error.isNotBlank())item{Text(error,color=MaterialTheme.colors.error,fontSize=13.sp)}
            if(!connected)item{Text("连接电脑后查看请求记录",fontSize=13.sp)}
            if(rows.isEmpty()&&!loading&&connected&&error.isBlank())item{Text(if(scoped)"本会话在当前范围暂无请求记录" else "当前范围暂无请求记录",fontSize=13.sp)}
            items(rows,key={it.optString("id")}){RequestRecordCard(it)}
            item{Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically){
                TextButton(onClick={cursors=cursors.dropLast(1);data=null},enabled=!loading&&cursors.size>1){Text("上一页")}
                Text("第 ${cursors.size} 页",fontSize=12.sp)
                TextButton(onClick={data?.optString("nextCursor")?.takeIf{it.isNotBlank()&&it!="null"}?.let{cursors=cursors+it;data=null}},enabled=!loading&&data?.optBoolean("hasMore")==true){Text("下一页")}
            }}
            }
        }
    }
}

@Composable internal fun RequestRangeSummaryCard(summary:JSONObject){
    val count=summary.requestNumber("requestCount")?.toLong()?:return
    if(count==0L)return
    val fields=summary.optJSONArray("partialFields")
    val partial=if(fields==null)emptySet() else (0 until fields.length()).mapTo(mutableSetOf()){fields.optString(it)}
    fun prefix(key:String)=if(key in partial)"≥" else ""
    fun usage(key:String)=summary.requestNumber(key)?.let{prefix(key)+requestNumber(it)}
    fun requests(key:String,value:Long)=prefix(key)+String.format(Locale.ROOT,"%,d",value)
    val metrics=listOfNotNull(
        usage("totalTokens")?.let{"总 Token" to it},
        "请求" to requests("requestCount",count),
        usage("inputTokens")?.let{"输入" to it},
        usage("outputTokens")?.let{"输出" to it},
        usage("cachedTokens")?.let{"缓存命中" to it},
        summary.requestNumber("cacheHitRate")?.takeIf{it<=1.0}?.let{"缓存命中率" to String.format(Locale.ROOT,"%.1f%%",it*100)},
        summary.requestNumber("failedCount")?.toLong()?.takeIf{it>0L}?.let{"失败" to requests("failedCount",it)},
    )
    DashboardCard(Modifier.fillMaxWidth().testTag("requestRangeSummary")){
        metrics.chunked(2).forEach{row->
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
                row.forEach{(label,value)->StatisticsCompactStat(label,value,Modifier.weight(1f))}
                if(row.size==1)Spacer(Modifier.weight(1f))
            }
        }
    }
}

@Composable internal fun RequestRecordCard(row:JSONObject){
    var expanded by remember(row.optString("id")){mutableStateOf(false)}
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    val time=row.requestNumber("time")?.let{Instant.ofEpochMilli(it.toLong()).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("MM-dd HH:mm:ss",Locale.ROOT))}?:"—"
    val source=requestSources.find{it.first==row.optString("source")}?.second?:row.optString("source")
    val cost=row.optJSONObject("cost")
    val provider=requestProviderLabel(row)
    val effort=row.optString("effort").takeUnless{it.isBlank()||it=="null"}?.let{effortName(it)}.orEmpty()
    val tier=row.optString("tier").takeUnless{it=="null"||it.isBlank()}
    val protocol=requestProtocolLabel(row.optString("protocol"))
    DashboardCard(Modifier.fillMaxWidth().clickable{expanded=!expanded}){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.Top){
            Column(Modifier.weight(1f).padding(end=8.dp),verticalArrangement=Arrangement.spacedBy(3.dp)){
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                    Text(requestModelLabel(row),Modifier.weight(1f),fontWeight=FontWeight.SemiBold,fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                    if(effort.isNotBlank())RequestTag(effort,emphasis=true)
                    tier?.let{RequestTag(requestTier(it))}
                    if(protocol.isNotBlank())RequestTag(protocol)
                }
                Text(listOf(requestMoney(cost),provider,time,source,when(row.optString("purpose")){"warmup"->"预热";"test"->"测试";"compact"->"压缩";"branch-summary"->"分支摘要";else->""}).filter{it.isNotBlank()}.joinToString(" · "),fontSize=10.sp,color=muted,maxLines=1,overflow=TextOverflow.Ellipsis)
            }
            ModernIcon(if(expanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,if(expanded)"收起详情" else "展开详情",Modifier.padding(start=8.dp).size(16.dp),muted)
        }
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
            RequestMetric("Token",requestNumber(row.requestNumber("totalTokens")),Modifier.weight(1f))
            RequestMetric(requestSpeedLabel(row),row.requestNumber("averageTPS")?.let{String.format(Locale.ROOT,"%.1f",it)}?:"—",Modifier.weight(1f))
            RequestMetric("缓存命中",nativeCacheHitRate(row.requestNumber("inputTokens"),row.requestNumber("cachedTokens")),Modifier.weight(1f))
        }
        if(row.optBoolean("failed"))Text("请求失败"+row.optString("errorCode").takeUnless{it=="null"||it.isBlank()}.orEmpty().let{if(it.isBlank())"" else " · $it"},color=MaterialTheme.colors.error,fontSize=12.sp)
        if(row.optString("kind")=="aggregate")Text("汇总 ${row.optInt("requestCount")} 次",fontSize=11.sp,color=muted)
        if(expanded){
            row.requestNumber("durationMs")?.let{Text(requestDurationLabel(row)+" "+requestSeconds(it),fontSize=12.sp,color=muted)}
            if(row.requestNumber("averageTPS")==null)Text("速度无法计算："+requestSpeedUnavailable(row),fontSize=11.sp,color=muted)
            Text("输入 ${requestNumber(row.requestNumber("inputTokens"))} · 输出 ${requestNumber(row.requestNumber("outputTokens"))}\n缓存读取 ${requestNumber(row.requestNumber("cachedTokens"))} · 写入 ${requestNumber(row.requestNumber("cacheWriteTokens"))}\n推理 ${requestNumber(row.requestNumber("reasoningTokens"))}\n首字 ${requestSeconds(row.requestNumber("firstTextMs"))} · 首输出 ${requestSeconds(row.requestNumber("firstOutputMs"))}",fontSize=12.sp,color=muted)
            row.requestNumber("firstByteMs")?.let{Text("首字节 ${requestSeconds(it)}",fontSize=11.sp,color=muted)}
            row.requestNumber("afterFirstOutputMs")?.let{Text("首输出后耗时 ${requestSeconds(it)}",fontSize=11.sp,color=muted)}
            row.optString("requestedTier").takeUnless{it.isBlank()||it=="null"}?.let{Text("请求服务档位 "+requestTier(it),fontSize=11.sp,color=muted)}
            Text(requestCostBasis(cost),fontSize=11.sp,color=muted)
            Text("速度口径："+requestTiming(row),fontSize=11.sp,color=muted)
            if(row.optString("sessionId").let{it.isNotBlank()&&it!="null"})Text(row.optString("sessionId"),fontSize=10.sp,color=muted,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
    }
}

@Composable private fun RequestModelPicker(value:String,options:List<Pair<String,String>>,truncated:Boolean,enabled:Boolean,onSelect:(String)->Unit,modifier:Modifier=Modifier){
    var expanded by remember{mutableStateOf(false)}
    var query by remember{mutableStateOf("")}
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    val label=when{value.isBlank()->"全部模型";else->options.find{it.first==value}?.second?:value.substringAfterLast("::")}
    Box(modifier){
        OutlinedButton(onClick={query="";expanded=true},enabled=enabled,modifier=Modifier.fillMaxWidth(),shape=Radius.Control,contentPadding=PaddingValues(horizontal=12.dp,vertical=4.dp)){
            Text("模型",fontSize=12.sp,color=muted,maxLines=1)
            Text(label,Modifier.weight(1f).padding(start=8.dp),fontSize=13.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
            ModernIcon(R.drawable.ic_lucide_chevron_down,"选择模型",Modifier.padding(start=8.dp).size(14.dp),muted)
        }
        // 搜索框需要真实输入：浮动菜单是非聚焦弹窗，键盘不会为里面的文本框弹出。
        DropdownMenu(expanded,onDismissRequest={expanded=false},modifier=Modifier.heightIn(max=420.dp).widthIn(max=320.dp)){
            OutlinedTextField(query,{query=it.take(120)},Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=6.dp),label={Text("搜索模型")},placeholder={Text("模型 ID 或名称")},singleLine=true)
            val matches=if(query.isBlank())options else options.map{it to fuzzyModelScore(query,it.first,it.second,"")}.filter{it.second>=0}
                .sortedWith(compareBy({-it.second},{it.first.second})).map{it.first}
            Column(Modifier.heightIn(max=280.dp).verticalScroll(rememberScrollState())){
                DropdownMenuItem(onClick={expanded=false;onSelect("")}){
                    Text("全部模型",Modifier.weight(1f),fontSize=13.sp,fontWeight=if(value.isBlank())FontWeight.Medium else FontWeight.Normal,maxLines=1,overflow=TextOverflow.Ellipsis)
                    if(value.isBlank())ModernIcon(R.drawable.ic_lucide_check,"已选择",Modifier.size(16.dp),MaterialTheme.colors.primary)
                }
                matches.forEach{(raw,name)->
                    DropdownMenuItem(onClick={expanded=false;onSelect(raw)}){
                        Text(name,Modifier.weight(1f),fontSize=13.sp,fontWeight=if(raw==value)FontWeight.Medium else FontWeight.Normal,maxLines=2,overflow=TextOverflow.Ellipsis)
                        if(raw==value)ModernIcon(R.drawable.ic_lucide_check,"已选择",Modifier.size(16.dp),MaterialTheme.colors.primary)
                    }
                }
            }
            if(matches.isEmpty())Text(if(options.isEmpty())"当前范围暂无模型选项" else "没有匹配的模型",Modifier.padding(horizontal=12.dp,vertical=10.dp),fontSize=12.sp,color=muted)
            else if(truncated)Text("模型较多，仅列出部分；可输入模型 ID 精确查询",Modifier.padding(horizontal=12.dp,vertical=8.dp),fontSize=11.sp,color=muted)
        }
    }
}

@Composable private fun RequestTag(value:String,emphasis:Boolean=false){
    val color=if(emphasis)MaterialTheme.colors.primary else MaterialTheme.colors.onSurface.copy(alpha=.68f)
    Text(value,Modifier.clip(Radius.Chip).background(color.copy(alpha=if(emphasis).10f else .06f)).padding(horizontal=7.dp,vertical=2.dp),fontSize=10.sp,fontWeight=FontWeight.Medium,color=color,maxLines=1)
}

@Composable private fun RequestMetric(label:String,value:String,modifier:Modifier=Modifier){
    Column(modifier,verticalArrangement=Arrangement.spacedBy(3.dp)){
        Text(value,fontSize=17.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
        Text(label,fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f),maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}
