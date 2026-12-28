package com.localcodex.control

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

internal data class QuotaOverviewWindow(val name:String,val remaining:Double,val resetsAt:String,val estimate:JSONObject?=null,val detail:String="",val poolId:String="",val group:String="",val description:String="",val window:String="")
internal data class QuotaOverviewAccount(val id:String,val label:String,val active:Boolean,val plan:String,val updatedAt:String,val stale:Boolean,val configured:Boolean,val reason:String,val windows:List<QuotaOverviewWindow>,val credits:JSONObject?=null,val usageLabel:String="")
internal data class QuotaOverviewSource(val id:String,val label:String,val accounts:List<QuotaOverviewAccount> = emptyList(),val refreshing:Boolean=false,val error:String="",val supported:Boolean=true,val refreshable:Boolean=true)

private fun QuotaOverviewSource.keepAccountsWhileRefreshing(previous:QuotaOverviewSource?):QuotaOverviewSource{
    if(previous==null||previous.accounts.isEmpty()||!supported)return this
    // A pending snapshot can be empty or incomplete. Removing rows here
    // invalidates the LazyColumn's visible account key and clamps its scroll.
    return if(refreshing||error.isNotBlank()&&accounts.isEmpty())copy(accounts=previous.accounts) else this
}
private fun JSONObject.quotaText(key:String)=optString(key).takeUnless{it=="null"}.orEmpty()
private fun quotaOverviewTime(value:String)=try{Instant.parse(value).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("MM-dd HH:mm",Locale.ROOT))}catch(_:Exception){"未读取"}
private fun isExpiredQuotaTime(value:String)=if(value.isBlank())false else try{!Instant.parse(value).isAfter(Instant.now())}catch(_:Exception){false}
private fun agyOverviewDuration(window:String):Double{
    val period=window.trim().lowercase(Locale.ROOT)
    if(period=="weekly")return 10080.0
    val match=Regex("^(\\d+)(m|h|d|w)$").matchEntire(period)?:return Double.NaN
    val factor=when(match.groupValues[2]){"m"->1.0;"h"->60.0;"d"->1440.0;else->10080.0}
    return match.groupValues[1].toDouble()*factor
}
private fun agyOverviewGroups(account:QuotaOverviewAccount)=groupAgyWindows(account.windows.mapNotNull{window->
    if(window.poolId.isBlank())return@mapNotNull null
    AgyWindowInput(window,window.name,window.poolId,window.group,window.description,window.window,agyOverviewDuration(window.window))
})
private fun agyVisibleGroupCount(groups:List<AgyWindowGroup<QuotaOverviewWindow>>):Int{
    if(groups.isEmpty())return 0
    var total=0
    var count=0
    for(group in groups){
        if(count>0&&total+group.items.size>4)break
        total+=group.items.size
        count++
    }
    return count.coerceAtLeast(1)
}
private fun parseQuotaOverview(value:JSONObject):QuotaOverviewSource{
    val accounts=value.optJSONArray("accounts")
    // Credits are an OpenAI balance; another harness carrying the field would
    // read as a Codex Credit under that source.
    val showCredits=value.quotaText("source")=="codex"
    return QuotaOverviewSource(value.quotaText("source"),value.quotaText("label"),(0 until (accounts?.length()?:0)).mapNotNull accountLoop@{index->
        val row=accounts?.optJSONObject(index)?:return@accountLoop null
        val windows=row.optJSONArray("windows")
        QuotaOverviewAccount(row.quotaText("id"),row.quotaText("label"),row.optBoolean("active"),row.quotaText("plan"),row.quotaText("updatedAt"),row.optBoolean("stale"),row.optBoolean("configured",true),row.quotaText("reason"),
            (0 until (windows?.length()?:0)).mapNotNull windowLoop@{windowIndex->
                val window=windows?.optJSONObject(windowIndex)?:return@windowLoop null
                val remaining=window.optDouble("remainingPercent",Double.NaN).takeIf{it.isFinite()&&it in 0.0..100.0}?:return@windowLoop null
                QuotaOverviewWindow(window.quotaText("name"),remaining,window.quotaText("resetsAt"),window.optJSONObject("estimate"),window.quotaText("detail"),
                    window.quotaText("poolId"),window.quotaText("group"),window.quotaText("description"),window.quotaText("window"))
            },if(showCredits)row.optJSONObject("credits") else null,row.quotaText("usageLabel"))
    },value.optBoolean("refreshing"),value.quotaText("error"),value.optBoolean("supported",true),value.optBoolean("refreshable",true))
}

@Composable internal fun NativeZcodeUsageQuota(quota:JSONObject?,loading:Boolean,sourceLabel:String="ZCode"){
    val accounts=quota?.let{parseQuotaOverview(it).accounts}.orEmpty()
    var expanded by remember{mutableStateOf(emptySet<String>())}
    if(accounts.isEmpty())DashboardCard{
        DashboardHeading("$sourceLabel 额度")
        Text(if(loading)"正在读取额度…" else quota?.quotaText("error")?.takeIf{it.isNotBlank()}?:quota?.quotaText("reason")?.takeIf{it.isNotBlank()}?:"未发现已登录账号",fontSize=13.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.65f))
    }
    accounts.forEach{account->
        DashboardCard{
            Row(verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_gauge,null,Modifier.size(15.dp),MaterialTheme.colors.primary)
                Text("$sourceLabel 额度",Modifier.padding(start=6.dp),fontSize=13.sp,fontWeight=FontWeight.SemiBold)
            }
            QuotaAccountHeading(account)
            val windows=if(account.id in expanded)account.windows else account.windows.take(4)
            windows.chunked(2).forEach{QuotaWindowRow(it)}
            if(account.windows.size>4)TextButton(onClick={expanded=if(account.id in expanded)expanded-account.id else expanded+account.id},modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
                Text(if(account.id in expanded)"收起额度" else "查看其余 ${account.windows.size-4} 项额度",fontSize=12.sp)
            }
            QuotaAccountFoot(account)
        }
    }
}

internal data class QuotaHistoryTarget(val sourceId:String,val sourceLabel:String,val accountId:String,val accountLabel:String)

@Composable internal fun NativeAllQuotas(vm:NativeViewModel,back:()->Unit,onWarmup:()->Unit,onViewUsage:(String)->Unit={}){
    val address=vm.state.address
    var sources by remember(vm,address){mutableStateOf(emptyList<QuotaOverviewSource>())}
    var reading by remember(vm,address){mutableStateOf(emptySet<String>())}
    var catalogRevision by remember(vm,address){mutableStateOf(0)}
    var catalogError by remember(vm,address){mutableStateOf("")}
    var revisions by remember(vm,address){mutableStateOf(emptyMap<String,Int>())}
    var historyTarget by remember(vm,address){mutableStateOf<QuotaHistoryTarget?>(null)}
    val submitted=remember(vm,address){mutableMapOf<String,Int>()}
    val owner=LocalLifecycleOwner.current
    var foreground by remember(owner){mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))}
    DisposableEffect(owner){
        val observer=LifecycleEventObserver{_,_->foreground=owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)}
        owner.lifecycle.addObserver(observer);onDispose{owner.lifecycle.removeObserver(observer)}
    }
    val active=LocalManagementPageActive.current
    val connected=vm.state.connected
    LaunchedEffect(vm,address,connected,active,foreground,catalogRevision){
        if(!connected||!active||!foreground)return@LaunchedEffect
        reading=reading+"catalog";catalogError=""
        try{
            val revisionsAtRead=revisions
            val sourcesAtRead=sources.associateBy{it.id}
            val result=vm.managementRequest("/api/mobile-management/statistics/quotas?source=all")
            val snapshot=withContext(Dispatchers.Default){
                val rows=result.getJSONArray("sources")
                (0 until rows.length()).map{index->parseQuotaOverview(rows.getJSONObject(index))}
            }
            sources=snapshot.map{source->
                val current=sources.find{it.id==source.id}
                if(current!=null&&(revisions[source.id]!=revisionsAtRead[source.id]||current!==sourcesAtRead[source.id]||source.id in reading))current
                else source.keepAccountsWhileRefreshing(current)
            }
        }catch(error:CancellationException){throw error}
        catch(error:Exception){catalogError=error.message?:"额度来源读取失败"}
        finally{reading=reading-"catalog"}
    }
    sources.filter{it.supported}.forEach{source->key(source.id){
        val id=source.id
        val revision=revisions[id]?:0
        LaunchedEffect(vm,address,connected,active,foreground,id,revision,source.refreshing){
            if(!connected||!active||!foreground||(revision<=(submitted[id]?:0)&&!source.refreshing))return@LaunchedEffect
            reading=reading+id
            try{
                // Consume an explicit refresh once. Returning from the background
                // only reads the running job; it never submits another refresh.
                if(revision>(submitted[id]?:0)){
                    submitted[id]=revision
                    vm.managementRequest("/api/mobile-management/statistics/quotas/refresh",JSONObject().put("source",id))
                }
                do{
                    val result=vm.managementRequest("/api/mobile-management/statistics/quotas?source=$id")
                    val row=result.optJSONArray("sources")?.optJSONObject(0)?:error("额度响应不完整")
                    val parsed=parseQuotaOverview(row)
                    require(parsed.id==id){"额度来源不匹配"}
                    sources=sources.map{if(it.id==id)parsed.keepAccountsWhileRefreshing(it) else it}
                    if(!parsed.refreshing)break
                    delay(2000)
                }while(true)
            }catch(error:CancellationException){throw error}
            catch(error:Exception){sources=sources.map{if(it.id==id)it.copy(error=error.message?:"额度读取失败")else it}}
            finally{reading=reading-id}
        }
    }}
    NativeAllQuotasContent(sources,reading,connected,back,onWarmup,catalogError,onViewUsage,agyAccountSwitch={
        NativeAgyQuotaAccountSwitch(vm,onSwitched={revisions=revisions+("agy" to ((revisions["agy"]?:0)+1))})
    },codexAccountSwitch={
        NativeQuotaAccountSwitch(vm,service="codex",label="切换账号",onSwitched={revisions=revisions+("codex" to ((revisions["codex"]?:0)+1))})
    },onViewHistory={target->historyTarget=target}){id->
        if(catalogError.isNotBlank()||sources.isEmpty())catalogRevision++
        val ids=if(id=="all")sources.filter{it.supported&&it.refreshable}.map{it.id}else listOf(id)
        revisions=revisions.toMutableMap().apply{ids.forEach{source->put(source,(get(source)?:0)+1)}}
    }
    historyTarget?.let{target->
        QuotaHistorySheet(vm,target,connected){historyTarget=null}
    }
}

@Composable private fun QuotaHistorySheet(vm:NativeViewModel,target:QuotaHistoryTarget,connected:Boolean,close:()->Unit){
    var days by rememberSaveable(target.sourceId,target.accountId){mutableIntStateOf(7)}
    var selectedSeries by rememberSaveable(target.sourceId,target.accountId){mutableStateOf("all")}
    var loading by remember(target.sourceId,target.accountId){mutableStateOf(true)}
    var error by remember(target.sourceId,target.accountId){mutableStateOf("")}
    var payload by remember(target.sourceId,target.accountId){mutableStateOf<QuotaHistoryPayload?>(null)}
    var payloadDays by remember(target.sourceId,target.accountId){mutableIntStateOf(days)}
    LaunchedEffect(vm,connected,target.sourceId,target.accountId,days){
        if(!connected){loading=false;error="连接电脑后查看变化表";return@LaunchedEffect}
        loading=true;error=""
        try{
            val accountParam=if(target.accountId.isNotBlank())"&accountId=${android.net.Uri.encode(target.accountId)}" else ""
            val response=vm.managementRequest("/api/mobile-management/statistics/quotas/history?source=${android.net.Uri.encode(target.sourceId)}&days=$days$accountParam")
            payload=parseQuotaHistoryPayload(response)
            payloadDays=days
        }catch(e:CancellationException){throw e}
        catch(e:Exception){error=e.message?.take(240).orEmpty().ifBlank{"额度变化表读取失败"}}
        finally{loading=false}
    }
    Sheet(title="${target.sourceLabel} · 额度变化表",close=close){
        Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(12.dp)){
            if(target.accountLabel.isNotBlank())Text(target.accountLabel,fontSize=13.sp,fontWeight=FontWeight.SemiBold)
            StatisticsTabStrip(listOf("1" to "近 24 小时","7" to "近 7 天","30" to "近 30 天","90" to "近 90 天"),days.toString(),{days=it.toInt();selectedSeries="all"})
            if(loading)NativeRunningTitle("正在读取额度变化表",rememberNativeRunningPulse(true),fontSize=12.sp)
            if(error.isNotBlank())Text(error,fontSize=12.sp,color=MaterialTheme.colors.error)
            payload?.let{QuotaHistoryBody(it,payloadDays,selectedSeries){selectedSeries=it}}
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable internal fun NativeAllQuotasContent(sources:List<QuotaOverviewSource>,reading:Set<String>,connected:Boolean,back:()->Unit,onWarmup:()->Unit,catalogError:String="",onViewUsage:(String)->Unit={},agyAccountSwitch:@Composable ()->Unit={},codexAccountSwitch:@Composable ()->Unit={},onViewHistory:(QuotaHistoryTarget)->Unit={},onRefresh:(String)->Unit){
    var selectedSource by rememberSaveable{mutableStateOf("all")}
    var currentOnly by rememberSaveable{mutableStateOf(false)}
    var expandedAccounts by rememberSaveable{mutableStateOf(emptyList<String>())}
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    val sourceOptions=remember(sources){listOf("all" to "全部来源")+sources.filter{it.supported}.map{it.id to it.label}}
    LaunchedEffect(sourceOptions,selectedSource){
        if(selectedSource!="all"&&sourceOptions.none{it.first==selectedSource})selectedSource="all"
    }
    NativeManagementPage("账号额度","",back,actions={
        TextButton(onClick=onWarmup){Text("自动预热")}
        ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新全部额度",{onRefresh("all")},enabled=connected&&reading.isEmpty())}){
        LazyColumn(Modifier.weight(1f).fillMaxWidth().testTag("allQuotaSources"),state=rememberNativeManagementListState(),contentPadding=nativeManagementPadding(PaddingValues(16.dp))){
            item{
                QuotaSourceTabs(sourceOptions,selectedSource){selectedSource=it}
                Spacer(Modifier.height(8.dp))
                StatisticsTabStrip(listOf("all" to "全部账号","current" to "当前账号"),if(currentOnly)"current" else "all",{currentOnly=it=="current"})
                Spacer(Modifier.height(12.dp))
            }
            if(!connected)item{Text("连接电脑后查看全部额度",fontSize=13.sp,color=muted)}
            if("catalog" in reading&&sources.isEmpty())item{NativeRunningTitle("正在读取额度来源",rememberNativeRunningPulse(true),fontSize=12.sp)}
            if(catalogError.isNotBlank())item{Text(catalogError,fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=4,overflow=TextOverflow.Ellipsis)}
            sources.filter{it.supported&&(selectedSource=="all"||it.id==selectedSource)}.forEach{source->
                item(key="source:${source.id}"){
                    QuotaSourceHeader(
                        source=source,
                        reading=source.id in reading,
                        connected=connected,
                        accountSwitch={
                            when(source.id){
                                "agy"->agyAccountSwitch()
                                "codex"->codexAccountSwitch()
                            }
                        },
                        onViewUsage={onViewUsage(source.id)},
                        onRefresh={onRefresh(source.id)},
                    )
                }
                val accounts=source.accounts.filter{!currentOnly||it.active}
                accounts.forEach{account->
                    val accountKey="${source.id}:${account.id}"
                    val expanded=accountKey in expandedAccounts
                    val toggle={expandedAccounts=if(expanded)expandedAccounts-accountKey else expandedAccounts+accountKey}
                    val openHistory={onViewHistory(QuotaHistoryTarget(source.id,source.label,account.id,account.label))}
                    val agyGroups=if(source.id=="agy")agyOverviewGroups(account) else emptyList()
                    item(key="account:$accountKey"){
                        if(!expanded){QuotaOverviewAccountCard(account,agyGroups,toggle,openHistory);Spacer(Modifier.height(12.dp))}
                        else QuotaAccountSegment(top=true){QuotaAccountHeading(account)}
                    }
                    if(expanded){
                        if(agyGroups.isNotEmpty()){
                            items(agyGroups.size,key={"agyGroup:$accountKey:$it"},contentType={"quota-agy-group"}){index->
                                QuotaAccountSegment{AgyOverviewGroupBlock(agyGroups[index])}
                            }
                        }else{
                            // Each pair is a lazy item; expanding an account does not
                            // compose its full model list inside one oversized card.
                            items(count=(account.windows.size+1)/2,key={"windows:$accountKey:$it"},contentType={"quota-window-row"}){index->
                                val first=index*2
                                QuotaAccountSegment{QuotaWindowRow(account.windows.subList(first,minOf(first+2,account.windows.size)))}
                            }
                        }
                        item(key="footer:$accountKey"){
                            QuotaAccountSegment(bottom=true){
                                Row(horizontalArrangement=Arrangement.spacedBy(12.dp)){
                                    TextButton(onClick=toggle,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){Text("收起额度",fontSize=12.sp)}
                                    TextButton(onClick=openHistory,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){Text("变化表",fontSize=12.sp)}
                                }
                                QuotaAccountFoot(account)
                            }
                            Spacer(Modifier.height(12.dp))
                        }
                    }
                }
                if(accounts.isEmpty())item(key="empty:${source.id}"){Text(if(source.id in reading)"正在读取账号信息" else if(currentOnly)"暂无当前账号额度" else "未发现已登录或保存的账号",fontSize=12.sp,color=muted)}
                if(source.error.isNotBlank())item(key="error:${source.id}"){Text(source.error,fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=4,overflow=TextOverflow.Ellipsis)}
            }
            val unsupported=if(selectedSource=="all")sources.filter{!it.supported} else emptyList()
            if(unsupported.isNotEmpty())item{Text(unsupported.joinToString("、"){it.label}+" 暂无可读取的官方额度；请求消耗可在用量统计中查看。",Modifier.padding(vertical=12.dp),fontSize=12.sp,color=muted)}
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable private fun QuotaSourceHeader(
    source:QuotaOverviewSource,
    reading:Boolean,
    connected:Boolean,
    accountSwitch:@Composable ()->Unit,
    onViewUsage:()->Unit,
    onRefresh:()->Unit,
){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    val status:@Composable ()->Unit={
        if(reading)NativeRunningTitle("正在更新",rememberNativeRunningPulse(true),fontSize=11.sp)
        else if(source.refreshing)Text("刷新中",fontSize=11.sp,color=muted)
    }
    val actions:@Composable ()->Unit={
        accountSwitch()
        ChromeButton(R.drawable.ic_lucide_chart_spline,"查看 ${source.label} 用量统计",onViewUsage,enabled=connected)
        ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新 ${source.label} 当前账号额度",onRefresh,enabled=connected&&source.refreshable&&!reading)
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top=10.dp,bottom=10.dp)){
        // Room for the title and its three controls on one line: keep the
        // compact single row. Below that the title and the actions split into
        // two rows, so nothing is squeezed (or pushed off-screen) at 390dp.
        if(maxWidth>=480.dp){
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                ModernIcon(R.drawable.ic_lucide_gauge,null,Modifier.size(16.dp),MaterialTheme.colors.primary)
                Text(source.label,Modifier.weight(1f),fontWeight=FontWeight.SemiBold,fontSize=15.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                status()
                actions()
            }
        }else{
            Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(2.dp)){
                FlowRow(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp),verticalArrangement=Arrangement.spacedBy(2.dp)){
                    ModernIcon(R.drawable.ic_lucide_gauge,null,Modifier.size(16.dp),MaterialTheme.colors.primary)
                    Text(source.label,fontWeight=FontWeight.SemiBold,fontSize=15.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                    status()
                }
                FlowRow(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(4.dp),verticalArrangement=Arrangement.spacedBy(2.dp)){actions()}
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable private fun QuotaSourceTabs(options:List<Pair<String,String>>,selected:String,onSelect:(String)->Unit){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    FlowRow(Modifier.fillMaxWidth().testTag("quotaSourceTabs"),horizontalArrangement=Arrangement.spacedBy(6.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
        options.forEach{(id,label)->
            val chosen=id==selected
            Surface(shape=Radius.Control,color=if(chosen)MaterialTheme.colors.primary.copy(alpha=.10f) else MaterialTheme.colors.onSurface.copy(alpha=.045f)){
                Box(Modifier.heightIn(min=48.dp).clickable{onSelect(id)}.testTag("quotaSource:$id").padding(horizontal=12.dp,vertical=8.dp),contentAlignment=Alignment.Center){
                    Text(label,fontSize=12.sp,fontWeight=if(chosen)FontWeight.SemiBold else FontWeight.Normal,color=if(chosen)MaterialTheme.colors.primary else muted,maxLines=1)
                }
            }
        }
    }
}

@Composable private fun QuotaOverviewAccountCard(account:QuotaOverviewAccount,agyGroups:List<AgyWindowGroup<QuotaOverviewWindow>>,onExpand:()->Unit,onViewHistory:()->Unit={}){
    DashboardCard(Modifier.fillMaxWidth()){
        QuotaAccountHeading(account)
        if(agyGroups.isNotEmpty()){
            val visibleCount=agyVisibleGroupCount(agyGroups)
            agyGroups.take(visibleCount).forEachIndexed{index,group->
                if(index>0)Divider(color=MaterialTheme.colors.onSurface.copy(alpha=.08f))
                AgyOverviewGroupBlock(group)
            }
            val hiddenWindows=agyGroups.drop(visibleCount).sumOf{it.items.size}
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically){
                if(hiddenWindows>0)TextButton(onClick=onExpand,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
                    Text("查看其余 $hiddenWindows 项额度",fontSize=12.sp)
                }else Spacer(Modifier.width(1.dp))
                TextButton(onClick=onViewHistory,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
                    Text("变化表",fontSize=12.sp)
                }
            }
        }else{
            account.windows.take(4).chunked(2).forEach{QuotaWindowRow(it)}
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically){
                if(account.windows.size>4)TextButton(onClick=onExpand,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
                    Text("查看其余 ${account.windows.size-4} 项额度",fontSize=12.sp)
                }else Spacer(Modifier.width(1.dp))
                TextButton(onClick=onViewHistory,modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
                    Text("变化表",fontSize=12.sp)
                }
            }
        }
        QuotaAccountFoot(account)
    }
}

@Composable private fun AgyOverviewGroupBlock(group:AgyWindowGroup<QuotaOverviewWindow>){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    var expanded by rememberSaveable(group.key){mutableStateOf(false)}
    Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        Row(Modifier.fillMaxWidth().clickable(enabled=group.description.isNotBlank()){expanded=!expanded}.heightIn(min=48.dp).padding(vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
            Text(group.title,Modifier.weight(1f),fontSize=12.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(group.description.isNotBlank())Text(if(expanded)"收起" else "详情",fontSize=11.sp,color=MaterialTheme.colors.primary)
        }
        if(expanded&&group.description.isNotBlank())Text(group.description,fontSize=10.sp,color=muted)
        val labelCounts=group.items.groupingBy{agyPeriodLabel(it.window,it.durationMins,it.name)}.eachCount()
        val displayWindows=group.items.map{item->
            val base=agyPeriodLabel(item.window,item.durationMins,item.name)
            val label=if((labelCounts[base]?:0)>1&&item.poolId.isNotBlank())"$base · ${item.poolId}" else base
            item.raw.copy(name=label)
        }
        displayWindows.chunked(2).forEach{QuotaWindowRow(it,isAgy=true)}
    }
}

@Composable private fun QuotaAccountSegment(top:Boolean=false,bottom:Boolean=false,content:@Composable ColumnScope.()->Unit){
    val base=Radius.Section
    val flat=CornerSize(0.dp)
    NativeLiquidSurface(Modifier.fillMaxWidth(),shape=base.copy(topStart=if(top)base.topStart else flat,topEnd=if(top)base.topEnd else flat,bottomStart=if(bottom)base.bottomStart else flat,bottomEnd=if(bottom)base.bottomEnd else flat),kind=NativeGlassKind.INSET){
        Column(Modifier.padding(start=16.dp,end=16.dp,top=if(top)16.dp else 6.dp,bottom=if(bottom)16.dp else 6.dp),verticalArrangement=Arrangement.spacedBy(12.dp),content=content)
    }
}

@Composable private fun QuotaAccountHeading(account:QuotaOverviewAccount){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
        Text(account.label,Modifier.weight(1f),fontSize=13.sp,fontWeight=FontWeight.SemiBold,maxLines=2,overflow=TextOverflow.Ellipsis)
        if(account.active&&account.usageLabel.isBlank())Text("当前",fontSize=11.sp,color=MaterialTheme.colors.primary,maxLines=1)
        if(account.plan.isNotBlank())Text(account.plan.uppercase(Locale.ROOT),fontSize=11.sp,color=muted,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
    if(account.usageLabel.isNotBlank())Text(account.usageLabel,fontSize=11.sp,color=MaterialTheme.colors.primary,maxLines=2,overflow=TextOverflow.Ellipsis)
    if(account.credits!=null)Text("Credits 余额  "+creditLabel(account.credits),fontSize=13.sp,fontWeight=FontWeight.Medium)
}

// ECNU's estimate converts the window quota into token capacity; credits/basis
// mark that observed-mix shape, while AGY reports pool tokens plus a dollar
// estimate. Reading one shape through the other's keys turns every missing
// number into 0, so each shape keeps to its own fields.
private fun quotaEstimateLabel(estimate:JSONObject?):String?{
    if(estimate==null)return null
    val state=estimate.optString("state")
    if(estimate.has("credits")||estimate.optString("basis")=="observed-mix"){
        val remaining=estimate.optDouble("remainingTokens",Double.NaN)
        if(state!="estimated")return if(remaining==0.0)"剩 0 Token" else "估算采样中"
        val tokens=estimate.optDouble("tokens",Double.NaN)
        if(!tokens.isFinite()||tokens<=0)return if(remaining.isFinite()&&remaining>=0)"剩 ${nativeTokenCount(remaining.toLong())} Token" else null
        val left=if(remaining.isFinite()&&remaining>=0)"约剩 ${nativeTokenCount(remaining.toLong())} Token" else "约可用 ${nativeTokenCount(tokens.toLong())} Token"
        return left+(if(estimate.optBoolean("partial"))" · 记录不全" else "")
    }
    if(state=="estimated"){
        val tokens=estimate.optDouble("tokens",Double.NaN)
        if(!tokens.isFinite()||tokens<0)return null
        val remaining=estimate.optDouble("remainingTokens",Double.NaN)
        val left=if(remaining.isFinite()&&remaining>=0)" · 剩 ${nativeTokenCount(remaining.toLong())} Token" else ""
        val usd=estimate.optDouble("usd",Double.NaN).takeIf{it.isFinite()}
        val amount=if(usd==null)"金额暂无价格" else (if(estimate.optBoolean("partial"))"部分金额 " else "")+"\$"+String.format(Locale.US,"%.2f",usd)
        return "本机折算 ${nativeTokenCount(tokens.toLong())} Token$left · $amount"
    }
    return "估算采样中"
}

private fun estimateShare(part:Double,total:Double):String?{
    if(!part.isFinite()||part<0||total<=0)return null
    val value=part/total*100
    if(value>0&&value<1.0)return "<1%"
    return Math.round(value).toInt().coerceIn(0,100).toString()+"%"
}

private fun estimateScenarioText(name:String,scenario:JSONObject?):String?{
    if(scenario==null)return null
    val perMillion=scenario.optDouble("creditsPerMillion",Double.NaN)
    if(!perMillion.isFinite())return null
    val remaining=scenario.optDouble("remainingTokens",Double.NaN)
    val left=if(remaining.isFinite()&&remaining>=0)" 剩 ${nativeTokenCount(remaining.toLong())} Token" else ""
    return "$name$left · ${String.format(Locale.US,"%.2f",perMillion)} credits/百万"
}

// Breakdown lines behind the compact estimate label. Only fields that actually
// exist form a line, so unknown values never render as zero; the local sample
// is described as 近期用量, never as the account's own consumption.
private fun quotaEstimateDetail(estimate:JSONObject?):List<String>{
    if(estimate==null||estimate.optString("state")!="estimated")return emptyList()
    val observed=estimate.has("credits")||estimate.optString("basis")=="observed-mix"
    val lines=mutableListOf<String>()
    if(observed){
        // 总额度容量与三情景剩余：同一批样本只切换计价时段，顶层字段即当前比例。
        val tokens=estimate.optDouble("tokens",Double.NaN)
        if(tokens.isFinite()&&tokens>0)lines.add("总额度 ≈ ${nativeTokenCount(tokens.toLong())} Token（当前峰谷比例）")
        estimateScenarioText("闲时全程",estimate.optJSONObject("scenarioOffPeak"))?.let{lines.add(it)}
        estimateScenarioText("峰时全程",estimate.optJSONObject("scenarioPeak"))?.let{lines.add(it)}
        estimate.optDouble("effectiveCreditsPerMillion",Double.NaN).takeIf{it.isFinite()}?.let{perMillion->
            val remaining=estimate.optDouble("remainingTokens",Double.NaN)
            val left=if(remaining.isFinite()&&remaining>=0)" 剩 ${nativeTokenCount(remaining.toLong())} Token" else ""
            lines.add("当前峰谷比例$left · ${String.format(Locale.US,"%.2f",perMillion)} credits/百万")}
        val sample=estimate.optDouble("sampleTokens",Double.NaN)
        val ratioParts=buildList{
            estimateShare(estimate.optDouble("peakTokens",Double.NaN),sample)?.let{add("Token $it")}
            val requests=estimate.optInt("requests",0)
            if(requests>0)estimateShare(estimate.optDouble("peakRequests",Double.NaN),requests.toDouble())?.let{add("请求 $it")}
            val peak=estimate.optDouble("peakCredits",Double.NaN)
            val offPeak=estimate.optDouble("offPeakCredits",Double.NaN)
            if(peak.isFinite()&&offPeak.isFinite()&&peak+offPeak>0)estimateShare(peak,peak+offPeak)?.let{add("成本 $it")}
        }
        if(ratioParts.isNotEmpty())lines.add("峰谷占比 "+ratioParts.joinToString(" · "))
        val cache=estimate.optDouble("cacheTokens",Double.NaN)
        val output=estimate.optDouble("outputTokens",Double.NaN)
        if(sample>0&&cache.isFinite()&&output.isFinite()){
            val miss=maxOf(0.0,sample-cache-output)
            lines.add("缓存 ${estimateShare(cache,sample)} · 输入 ${estimateShare(miss,sample)} · 输出 ${estimateShare(output,sample)}")
        }
        estimate.optJSONObject("models")?.let{models->
            val mix=models.keys().asSequence().mapNotNull{model->
                val row=models.optJSONObject(model)?:return@mapNotNull null
                val tokens=row.optDouble("tokens",Double.NaN)
                val share=if(tokens.isFinite()&&tokens>0)estimateShare(tokens,sample) else null
                if(share==null)null else "$model $share"
            }.toList()
            if(mix.isNotEmpty())lines.add(mix.joinToString(" · "))
        }
        val sampleParts=buildList{
            val requests=estimate.optInt("requests",-1)
            if(requests>0)add("${String.format(Locale.US,"%,d",requests)} 次")
            if(sample>0)add("${nativeTokenCount(sample.toLong())} Token")
            val since=estimate.optString("sampleSince")
            val until=estimate.optString("sampleUntil")
            if(since.isNotBlank()&&until.isNotBlank())add(quotaOverviewTime(since)+"–"+quotaOverviewTime(until))
        }
        if(sampleParts.isNotEmpty())lines.add("样本 "+sampleParts.joinToString(" · "))
        if(estimate.optInt("unpriced",0)>0)lines.add("${estimate.optInt("unpriced",0)} 次无公开单价")
        val missing=estimate.optJSONArray("missingSources")?.takeIf{it.length()>0}
        if(missing!=null)lines.add("样本未含 "+(0 until missing.length()).joinToString("、"){missing.optString(it)})
    }else{
        estimate.optDouble("usdPerMillion",Double.NaN).takeIf{it.isFinite()}?.let{
            lines.add("综合 \$${String.format(Locale.US,"%.2f",it)}/百万 Token")}
        val sampleParts=buildList{
            val sample=estimate.optDouble("sampleTokens",Double.NaN)
            if(sample.isFinite()&&sample>0)add("${nativeTokenCount(sample.toLong())} Token")
            val requests=estimate.optInt("requests",-1)
            if(requests>0)add("${String.format(Locale.US,"%,d",requests)} 次")
            val intervals=estimate.optInt("intervals",-1)
            if(intervals>0)add("$intervals 个区间")
        }
        if(sampleParts.isNotEmpty())lines.add("样本 "+sampleParts.joinToString(" · "))
    }
    if(estimate.optBoolean("partial"))lines.add("记录不全")
    return lines
}

@Composable private fun QuotaWindowRow(group:List<QuotaOverviewWindow>,isAgy:Boolean=false){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(16.dp)){
        group.forEach{window->
            val expired=isAgy&&isExpiredQuotaTime(window.resetsAt)
            Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(5.dp)){
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    Text(window.name,Modifier.weight(1f),fontSize=12.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                    Text(if(expired)"—" else "${window.remaining.toInt()}%",fontSize=18.sp,fontWeight=FontWeight.Medium,color=if(!expired&&window.remaining<10)MaterialTheme.colors.error else MaterialTheme.colors.onSurface,maxLines=1)
                }
                if(!expired)LinearProgressIndicator((window.remaining/100).toFloat(),Modifier.fillMaxWidth().height(5.dp),color=if(window.remaining<10)MaterialTheme.colors.error else MaterialTheme.colors.primary,backgroundColor=MaterialTheme.colors.onSurface.copy(alpha=.065f))
                if(window.detail.isNotBlank())Text(window.detail,fontSize=10.sp,color=muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                Text(if(expired)"额度记录已过期，请刷新" else if(window.resetsAt.isNotBlank())quotaOverviewTime(window.resetsAt)+" 重置" else "重置时间未提供",fontSize=10.sp,color=muted)
                quotaEstimateLabel(window.estimate)?.let{Text(it,fontSize=10.sp,color=muted)}
                val detailLines=quotaEstimateDetail(window.estimate)
                if(detailLines.isNotEmpty()){
                    var showEstimateDetail by rememberSaveable("estimate",window.name,window.resetsAt){mutableStateOf(false)}
                    Text(if(showEstimateDetail)"收起" else "详情",Modifier.clickable{showEstimateDetail=!showEstimateDetail}.padding(vertical=12.dp),fontSize=10.sp,color=MaterialTheme.colors.primary)
                    if(showEstimateDetail)Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
                        detailLines.forEach{Text(it,fontSize=10.sp,color=muted)}
                    }
                }
            }
        }
        if(group.size==1)Spacer(Modifier.weight(1f))
    }
}

@Composable private fun QuotaAccountFoot(account:QuotaOverviewAccount){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.62f)
    if(account.windows.any{it.estimate!=null})Text("本机用量折算，账号归属无法确认",fontSize=10.sp,color=muted)
    if(account.windows.isEmpty()&&account.reason.isBlank())Text(if(account.configured)"暂无额度记录" else "未登录",fontSize=12.sp,color=muted)
    Text(if(account.updatedAt.isNotBlank())quotaOverviewTime(account.updatedAt)+" 采集"+(if(account.stale)" · 上次成功数据" else "")else "尚无采集记录",fontSize=10.sp,color=muted)
    if(account.reason.isNotBlank())Text(account.reason,fontSize=11.sp,color=muted,maxLines=3,overflow=TextOverflow.Ellipsis)
}
