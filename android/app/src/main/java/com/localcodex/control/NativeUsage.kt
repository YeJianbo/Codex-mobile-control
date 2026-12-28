package com.localcodex.control

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

private val usageMuted:Color @Composable get()=MaterialTheme.colors.onSurface.copy(alpha=0.65f)
private fun quotaWindowLabel(mins:Double)=when{
    !mins.isFinite()||mins<=0->"额度"
    mins>=1440->"${String.format(Locale.ROOT,"%.1f",mins/1440).removeSuffix(".0")}d 额度"
    else->"${String.format(Locale.ROOT,"%.1f",mins/60).removeSuffix(".0")}h 额度"
}
private fun quotaPlanLabel(value:String):String=when(value.lowercase(Locale.ROOT).replace("-", "").replace("_", "").replace(" ", "")){
    "pro100"->"PRO100"
    "pro200"->"PRO200"
    "prolite"->"PRO Lite"
    "promax"->"PRO Max"
    else->value.uppercase(Locale.ROOT)
}
/** The account switcher keeps the harness name; the account identity is the payload. */
private fun usageSwitchLabel(harness:String,accountLabel:String?):String{
    val account=accountLabel?.takeIf{it.isNotBlank()&&it!="null"}
    val name=usageHarnessLabel(harness)
    return if(account==null)name else "$name · $account"
}

/** Server quota timestamps arrive as UTC ISO instants, occasionally with an
 * explicit offset or as epoch values on older payloads. Every display path
 * goes through this one parser so a "+08:00" offset or a seconds value
 * cannot silently drop the sample time. */
internal fun parseQuotaInstantMillis(value:String?):Long?{
    val text=value?.trim()?.takeIf{it.isNotBlank()&&it!="null"}?:return null
    try{return Instant.parse(text).toEpochMilli()}catch(_:Exception){}
    try{return OffsetDateTime.parse(text).toInstant().toEpochMilli()}catch(_:Exception){}
    val numeric=text.toDoubleOrNull()?.takeIf{it.isFinite()}?:return null
    return if(kotlin.math.abs(numeric)<1e12)(numeric*1000).toLong() else numeric.toLong()
}
internal fun quotaInstantMillis(quota:JSONObject?,key:String):Long?{
    if(quota==null||!quota.has(key)||quota.isNull(key))return null
    return when(val raw=quota.opt(key)){
        is Number->if(kotlin.math.abs(raw.toDouble())<1e12)(raw.toDouble()*1000).toLong() else raw.toLong()
        is String->parseQuotaInstantMillis(raw)
        else->parseQuotaInstantMillis(raw?.toString())
    }
}
/** Most recent valid sample/check time on a quota payload, mirroring the Web
 * overview: the top-level updatedAt/checkedAt/sampledAt plus each account's
 * own updatedAt for provider sources. */
internal fun quotaSampledAtMillis(quota:JSONObject?):Long?{
    if(quota==null)return null
    val candidates=mutableListOf<Long>()
    for(key in listOf("updatedAt","checkedAt","sampledAt"))quotaInstantMillis(quota,key)?.let{candidates.add(it)}
    val accounts=quota.optJSONArray("accounts")
    for(i in 0 until (accounts?.length()?:0)){
        val account=accounts?.optJSONObject(i)?:continue
        for(key in listOf("updatedAt","checkedAt","sampledAt"))quotaInstantMillis(account,key)?.let{candidates.add(it)}
    }
    return candidates.maxOrNull()
}
internal fun formatQuotaLocalTime(millis:Long,zoneId:ZoneId=ZoneId.systemDefault()):String=
    DateTimeFormatter.ofPattern("M月d日 HH:mm",Locale.ROOT).withZone(zoneId).format(Instant.ofEpochMilli(millis))
internal fun quotaHasCachedAccounts(quota:JSONObject?):Boolean=(quota?.optJSONArray("accounts")?.length()?:0)>0
internal fun quotaSourceRefreshing(source:JSONObject?,usageLoading:Boolean):Boolean{
    if(source?.optBoolean("refreshing")==true)return true
    return usageLoading&&(quotaHasCachedAccounts(source)||quotaSampledAtMillis(source)!=null)
}
internal data class QuotaStatusText(val refreshing:Boolean,val stale:Boolean,val sampledAtMillis:Long?,val notice:String?)
/** While a refresh is in flight the settled failure of the previous attempt
 * must stay hidden behind the refresh state and the last valid sample time;
 * only a settled stale payload surfaces its reason. */
internal fun quotaStatusText(quota:JSONObject?,usageLoading:Boolean,hasWindows:Boolean,isAgy:Boolean,hasCached:Boolean?=null):QuotaStatusText{
    val sampled=quotaSampledAtMillis(quota)
    val refreshing=quota?.optBoolean("refreshing")==true||(usageLoading&&(hasCached?:(hasWindows||sampled!=null)))
    val stale=quota?.optBoolean("stale")==true
    val notice=if(refreshing||!stale)null else{
        val reason=if(isAgy&&quota!=null)agyJsonText(quota,"reason").takeIf{it.isNotBlank()} else null
        reason?:if(hasWindows)"实时额度不可用，显示上次记录" else "额度暂不可用"
    }
    return QuotaStatusText(refreshing,stale,sampled,notice)
}
internal fun quotaRefreshingText(sampledAtMillis:Long?,zoneId:ZoneId=ZoneId.systemDefault()):String=
    sampledAtMillis?.let{"刷新中 · 上次采样 ${formatQuotaLocalTime(it,zoneId)}"}?:"刷新中…"
/** Copy a provider/ZCode payload for display while a refresh is in flight:
 * the stale flags and the previous failure belong to the last settled
 * attempt, so the shared footer must not render them as a live failure.
 * The source payload itself is never mutated. */
internal fun quotaForDisplay(quota:JSONObject?,refreshing:Boolean):JSONObject?{
    if(quota==null||!refreshing)return quota
    val copy=JSONObject(quota.toString())
    copy.remove("error");copy.remove("reason");copy.put("stale",false);copy.put("refreshing",true)
    val accounts=copy.optJSONArray("accounts")
    for(i in 0 until (accounts?.length()?:0)){
        val account=accounts?.optJSONObject(i)?:continue
        account.remove("error");account.remove("reason");account.put("stale",false)
    }
    return copy
}

internal data class AgyWindowInput<T>(
    val raw:T,
    val name:String,
    val poolId:String,
    val group:String,
    val description:String,
    val window:String,
    val durationMins:Double
)
internal data class AgyWindowGroup<T>(
    val key:String,
    val title:String,
    val description:String,
    val items:List<AgyWindowInput<T>>
)
internal fun agyJsonText(value:JSONObject,key:String)=value.optString(key).takeIf{it.isNotBlank()&&it!="null"}.orEmpty()
internal fun isAgyGeminiPool(poolId:String,group:String=""):Boolean{
    val id=poolId.trim()
    if(id.isEmpty())return false
    return Regex("^gemini(?:[-_:]|$)",RegexOption.IGNORE_CASE).containsMatchIn(id)||
        (group.isNotBlank()&&Regex("^gemini\\b",RegexOption.IGNORE_CASE).containsMatchIn(group.trim()))
}
private fun cleanAgyGroupTitle(value:String)=value.trim()
    .replace(Regex("\\s+models$",RegexOption.IGNORE_CASE),"")
    .replace(Regex("\\s+and\\s+",RegexOption.IGNORE_CASE)," / ")
    .trim()
private fun agyPoolBase(poolId:String,window:String):String{
    val id=poolId.trim()
    val w=window.trim()
    val stripped=when{
        w.equals("weekly",ignoreCase=true)||w.equals("7d",ignoreCase=true)->id.replace(Regex("[-_](?:weekly|7d)$",RegexOption.IGNORE_CASE),"")
        w.isNotBlank()->id.replace(Regex("[-_]${Regex.escape(w)}$",RegexOption.IGNORE_CASE),"")
        else->id
    }
    return if(stripped!=id)stripped else id.replace(Regex("[-_](?:5h|7d|weekly|daily|monthly|\\d+[mhdw])$",RegexOption.IGNORE_CASE),"")
}
private fun agyGroupIdentity(name:String,poolId:String,group:String,window:String):Pair<String,String>{
    val cleanGroup=cleanAgyGroupTitle(group)
    val base=agyPoolBase(poolId,window)
    val fromName=name.replace(Regex("\\s*·\\s*(?:5h|7d|weekly|daily|monthly|\\d+[mhdw])$",RegexOption.IGNORE_CASE),"").trim()
    // 按归一化 poolId 区分不同 Gemini/Argon 池，避免同一 group 下的多个独立池被合并。
    if(base.isNotBlank()){
        val title=fromName.ifBlank{cleanGroup.ifBlank{base}}
        return "pool:${base.lowercase(Locale.ROOT)}" to title
    }
    if(cleanGroup.isNotBlank()){
        return "group:${cleanGroup.lowercase(Locale.ROOT)}" to cleanGroup
    }
    val fallback=fromName.ifBlank{poolId.ifBlank{"quota"}}
    return "pool:${fallback.lowercase(Locale.ROOT)}" to fallback
}
internal fun agyPeriodLabel(window:String,durationMins:Double,fallbackName:String=""):String{
    val w=window.trim()
    return when{
        w.equals("5h",ignoreCase=true)->"5h 额度"
        w.equals("weekly",ignoreCase=true)||w.equals("7d",ignoreCase=true)->"7d 额度"
        w.isNotBlank()->"$w 额度"
        durationMins.isFinite()&&durationMins>0->quotaWindowLabel(durationMins)
        fallbackName.isNotBlank()->fallbackName
        else->"额度"
    }
}
internal fun <T> groupAgyWindows(items:List<AgyWindowInput<T>>):List<AgyWindowGroup<T>>{
    if(items.isEmpty())return emptyList()
    val buckets=LinkedHashMap<String,Pair<String,MutableList<AgyWindowInput<T>>>>()
    items.forEach{item->
        val (key,title)=agyGroupIdentity(item.name,item.poolId,item.group,item.window)
        val entry=buckets.getOrPut(key){title to mutableListOf()}
        entry.second.add(item)
    }
    return buckets.entries.map{(key,value)->
        val (title,list)=value
        val sorted=list.sortedBy{if(it.durationMins.isFinite()&&it.durationMins>0)it.durationMins else Double.MAX_VALUE}
        val desc=sorted.mapNotNull{it.description.trim().takeIf{d->d.isNotEmpty()}}.distinct().joinToString(" · ")
        AgyWindowGroup(key,title,desc,sorted)
    }.sortedBy{group->
        when{
            group.key=="gemini"->0
            group.key.contains("argon")||group.title.contains("argon",ignoreCase=true)->1
            else->2
        }
    }
}

/** Identity of one quota-history read: a late response from another gateway,
 * harness, account or range must never replace the current chart. */
private data class QuotaHistoryReadKey(
    val gateway:String,
    val certificateSha256:String,
    val harness:String,
    val source:String,
    val accountId:String,
    val days:Int
)

@Composable internal fun NativeUsage(vm:NativeViewModel,onOpenAllQuotas:()->Unit={}){
    val s=vm.state
    val data=s.usage
    val quota=data?.optJSONObject("quota")
    val providerQuotas=data?.optJSONObject("providerQuotas")
    val providerSources=providerQuotas?.optJSONArray("sources")
    val windows=quota?.optJSONArray("windows")
    val quotaWindows=remember(windows,s.harness){
        val received=(0 until (windows?.length()?:0)).map{windows!!.getJSONObject(it)}
        if(s.harness=="codex")listOf(300.0,10080.0).map{duration->duration to received.firstOrNull{it.optDouble("durationMins",Double.NaN)==duration}}
        else received.map{it.optDouble("durationMins",Double.NaN) to it}
    }
    val agyGroups=remember(windows,s.harness){
        if(!nativeIsAgy(s.harness))emptyList()
        else groupAgyWindows((0 until (windows?.length()?:0)).mapNotNull{index->
            val obj=windows!!.optJSONObject(index)?:return@mapNotNull null
            val poolId=agyJsonText(obj,"poolId")
            val group=agyJsonText(obj,"group")
            if(!isAgyGeminiPool(poolId,group))return@mapNotNull null
            AgyWindowInput(obj,agyJsonText(obj,"name"),poolId,group,agyJsonText(obj,"description"),agyJsonText(obj,"window"),obj.optDouble("durationMins",Double.NaN))
        })
    }
    val accountHasWindows=if(nativeIsAgy(s.harness))agyGroups.isNotEmpty() else (windows?.length()?:0)>0
    val quotaStatus=quotaStatusText(quota,s.usageLoading,accountHasWindows,nativeIsAgy(s.harness))
    val anyProviderRefreshing=(0 until (providerSources?.length()?:0)).any{index->quotaSourceRefreshing(providerSources?.optJSONObject(index),s.usageLoading)}
    val trend=data?.optJSONArray("quotaTrend")
    val (start,now)=remember(data,s.usageDataDays){
        val end=System.currentTimeMillis()
        val begin=if(s.usageDataDays==1)java.util.Calendar.getInstance().apply{set(java.util.Calendar.HOUR_OF_DAY,0);set(java.util.Calendar.MINUTE,0);set(java.util.Calendar.SECOND,0);set(java.util.Calendar.MILLISECOND,0)}.timeInMillis else end-s.usageDataDays*86400000L
        begin to end
    }
    val historySource=remember(s.harness,providerSources){
        when(s.harness){
            "codex"->"codex"
            "antigravity","agy-desktop"->"agy"
            "claude"->"claude"
            "zcode"->"zcode"
            "opencode"->"opencode"
            "pi"->{
                val first=(0 until (providerSources?.length()?:0)).firstNotNullOfOrNull{idx->providerSources?.optJSONObject(idx)?.optString("source")?.takeIf{it in setOf("ecnu","opencode","zcode")}}
                first?:"ecnu"
            }
            else->""
        }
    }
    // AGY history is account-scoped: the endpoint returns every account when
    // accountId is omitted, so an unknown account must never trigger a read.
    val agyAccountId=if(nativeIsAgy(s.harness))quota?.optString("accountId")?.takeIf{it.isNotBlank()&&it!="null"}.orEmpty() else ""
    val accountKey=remember(s.address,s.certificateSha256,s.harness,historySource,agyAccountId){
        listOf(s.address,s.certificateSha256,s.harness,historySource,agyAccountId)
    }
    val historyKey=remember(accountKey,s.usageDataDays){
        QuotaHistoryReadKey(s.address,s.certificateSha256,s.harness,historySource,agyAccountId,s.usageDataDays)
    }
    var inlinePoints by remember(vm,accountKey){mutableStateOf(emptyList<QuotaPoint>())}
    var fallbackHistory by remember(vm,accountKey){mutableStateOf<QuotaHistoryPayload?>(null)}
    var displayedWindow by remember(vm,accountKey){mutableStateOf(Triple(start,now,s.usageDataDays))}
    var seenTrend by remember(vm,accountKey){mutableStateOf(false)}
    // Keep the chart for this account while switching ranges so the card never
    // collapses and clamps the sheet scroll back to the top.
    LaunchedEffect(vm,s.connected,historyKey,trend,start,now){
        val parsed=if(trend==null||trend.length()==0)emptyList() else withContext(Dispatchers.Default){
            (0 until trend.length()).mapNotNull{index->
                val item=trend.optJSONObject(index)?:return@mapNotNull null
                val at=item.optLong("at");val remaining=item.optDouble("remainingPercent",Double.NaN)
                if(at !in start..now||!remaining.isFinite())null else QuotaPoint(at,item.optInt("durationMins"),remaining.toFloat(),item.optString("seriesId").takeIf{it.isNotBlank()}?:item.optInt("durationMins").toString())
            }
        }
        if(parsed.isNotEmpty()||!s.connected||historySource.isBlank()||historySource=="agy"&&agyAccountId.isBlank()){
            inlinePoints=parsed
            fallbackHistory=null
            displayedWindow=Triple(start,now,s.usageDataDays)
            if(parsed.isNotEmpty())seenTrend=true
            return@LaunchedEffect
        }
        val accountFilter=agyAccountId.takeIf{historySource=="agy"}
        val payload=try{
            val accountParam=accountFilter?.let{"&accountId=${android.net.Uri.encode(it)}"}.orEmpty()
            val response=vm.managementRequest("/api/mobile-management/statistics/quotas/history?source=${android.net.Uri.encode(historySource)}&days=${s.usageDataDays}$accountParam")
            withContext(Dispatchers.Default){
                parseQuotaHistoryPayload(response,accountFilter,accountFilter?.let{start..now})
            }
        }catch(error:CancellationException){throw error}
        catch(_:Exception){null}
        if(payload!=null){
            inlinePoints=emptyList()
            fallbackHistory=payload
            displayedWindow=Triple(start,now,s.usageDataDays)
            if(payload.points.isNotEmpty())seenTrend=true
        }
    }
    val effectivePoints=inlinePoints.ifEmpty{fallbackHistory?.points.orEmpty()}
    val hasQuotaTrend=effectivePoints.isNotEmpty()

    val showRangeTabs=seenTrend||hasQuotaTrend||historySource=="zcode"||historySource=="opencode"||historySource=="ecnu"||historySource=="claude"
    val rangeTabs:@Composable ()->Unit={
        DashboardTabs(listOf("1" to "今天","7" to "近 7 天","30" to "近 30 天"),s.usageDays.toString(),{vm.loadUsage(it.toInt())})
    }
    Column(verticalArrangement=Arrangement.spacedBy(12.dp)){
        if(s.harness=="zcode"){
            val zcodeStatus=quotaStatusText(quota,s.usageLoading,hasWindows=false,isAgy=false,hasCached=quotaHasCachedAccounts(quota))
            NativeZcodeUsageQuota(quotaForDisplay(quota,zcodeStatus.refreshing),s.usageLoading||zcodeStatus.refreshing,usageHarnessLabel(s.harness))
        }
        else if((windows?.length()?:0)>0||(providerSources?.length()?:0)==0)DashboardCard(Modifier.testTag("accountQuotaCard")){
            Row(Modifier.fillMaxWidth().heightIn(min=48.dp),verticalAlignment=Alignment.CenterVertically){
                val accountLabel=quota?.optString("accountLabel")?.takeIf{it.isNotBlank()&&it!="null"}
                when{
                    nativeIsAgy(s.harness)->NativeAgyQuotaAccountSwitch(vm,label=usageSwitchLabel(s.harness,accountLabel),modifier=Modifier.weight(1f).heightIn(min=48.dp).testTag("accountQuotaHeading"),fixedTarget=if(s.harness=="agy-desktop")"desktop" else "cli",onSwitched={vm.loadUsage(s.usageDays)})
                    s.harness=="codex"->NativeQuotaAccountSwitch(vm,service="codex",label=usageSwitchLabel(s.harness,accountLabel),modifier=Modifier.weight(1f).heightIn(min=48.dp).testTag("accountQuotaHeading"),onSwitched={vm.loadUsage(s.usageDays)})
                    else->Row(Modifier.weight(1f).heightIn(min=48.dp),verticalAlignment=Alignment.CenterVertically){
                        NativeHarnessIcon(s.harness,Modifier.padding(end=6.dp).size(16.dp),usageMuted)
                        Text("${usageHarnessLabel(s.harness)} 账号额度",Modifier.testTag("accountQuotaHeading"),fontSize=15.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                }
                if(s.usageLoading||quotaStatus.refreshing){
                    CircularProgressIndicator(Modifier.padding(start=6.dp).size(16.dp).testTag("quotaRefreshing").semantics{contentDescription="正在更新额度"},strokeWidth=2.dp)
                }
                TextButton(onClick=onOpenAllQuotas,contentPadding=PaddingValues(horizontal=8.dp),modifier=Modifier.heightIn(min=48.dp).testTag("openAllQuotas")){Text("全部额度",fontSize=12.sp)}
                quota?.optString("plan")?.takeIf{it.isNotBlank()&&it!="null"}?.let{
                    Text(quotaPlanLabel(it),Modifier.clip(Radius.Inset).background(MaterialTheme.colors.primary.copy(alpha=0.08f)).padding(horizontal=9.dp,vertical=4.dp),fontSize=11.sp,fontWeight=FontWeight.SemiBold,color=MaterialTheme.colors.primary)
                }
            }
            if(nativeIsAgy(s.harness)){
                val headingText=usageSwitchLabel(s.harness,quota?.optString("accountLabel"))
                val usageMetaParts=buildList{
                    quota?.optString("usageLabel")?.takeIf{it.isNotBlank()&&it!="null"}?.let{raw->
                        val norm=raw.trim().lowercase(Locale.ROOT)
                        val headingNorm=headingText.lowercase(Locale.ROOT)
                        if(!headingNorm.contains(norm)&&!norm.contains(usageHarnessLabel(s.harness).lowercase(Locale.ROOT))){
                            add(raw.trim())
                        }
                    }
                    quotaStatus.sampledAtMillis?.let{at->
                        val suffix=when{
                            quotaStatus.refreshing->" · 刷新中"
                            quotaStatus.stale->" · 上次记录"
                            else->""
                        }
                        add(formatQuotaLocalTime(at)+" 采集"+suffix)
                    }
                }
                if(usageMetaParts.isNotEmpty()){
                    Text(usageMetaParts.joinToString(" · "),fontSize=11.sp,color=usageMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
                }
            }
            if(windows==null&&data==null&&s.usageLoading)Text("正在读取账号额度…",color=usageMuted,fontSize=13.sp)
            if(nativeIsAgy(s.harness)){
                agyGroups.forEachIndexed{groupIndex,group->
                    if(groupIndex>0)Divider(color=usageMuted.copy(alpha=0.12f))
                    var expanded by remember(group.key){mutableStateOf(false)}
                    val hasDetails=group.description.isNotBlank()
                    Row(
                        Modifier.fillMaxWidth().let{m->if(hasDetails)m.clip(Radius.Inset).clickable{expanded=!expanded}.heightIn(min=48.dp).padding(vertical=6.dp) else m},
                        verticalAlignment=Alignment.CenterVertically,
                        horizontalArrangement=Arrangement.spacedBy(6.dp)
                    ){
                        Text(group.title,Modifier.weight(1f),fontSize=13.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
                        if(hasDetails){
                            Text(if(expanded)"收起" else "详情",fontSize=11.sp,color=MaterialTheme.colors.primary)
                        }
                    }
                    if(expanded&&hasDetails){
                        Text(group.description,fontSize=11.sp,color=usageMuted)
                    }
                    val labelCounts=group.items.groupingBy{agyPeriodLabel(it.window,it.durationMins,it.name)}.eachCount()
                    val cells=group.items.map{item->
                        val window=item.raw
                        val reset=window.optLong("resetsAt",0)
                        val expired=reset>0&&reset<=System.currentTimeMillis()/1000
                        val remaining=window.optDouble("remainingPercent",Double.NaN).takeIf{it.isFinite()&&!expired}?.coerceIn(0.0,100.0)
                        val baseLabel=agyPeriodLabel(item.window,item.durationMins,item.name)
                        val title=if((labelCounts[baseLabel]?:0)>1&&item.poolId.isNotBlank())"$baseLabel · ${item.poolId}" else baseLabel
                        val resetText=when{
                            expired->"已过期"
                            reset>0->SimpleDateFormat("M/d HH:mm",Locale.getDefault()).format(Date(reset*1000))+" 重置"
                            else->"重置时间未知"
                        }
                        QuotaGridCellData(title,resetText,remaining)
                    }
                    QuotaWindowGrid(cells)
                }
            }else if(quotaWindows.isNotEmpty()){
                val cells=quotaWindows.map{(mins,window)->
                    val reset=window?.optLong("resetsAt",0)?:0
                    val remaining=window?.optDouble("remainingPercent",Double.NaN)?.takeIf{it.isFinite()}?.coerceIn(0.0,100.0)
                    val label=quotaWindowLabel(mins)
                    val title=if(s.harness=="codex")label else window?.optString("name")?.takeIf{it.isNotBlank()&&it!="null"}?:label
                    val resetText=if(reset>0)SimpleDateFormat("M/d HH:mm",Locale.getDefault()).format(Date(reset*1000))+" 重置" else "重置时间未知"
                    QuotaGridCellData(title,resetText,remaining)
                }
                QuotaWindowGrid(cells)
            }
            val hasWindows=accountHasWindows
            if(!hasWindows&&!quotaStatus.refreshing&&!(data==null&&s.usageLoading)&&!(nativeIsAgy(s.harness)&&quota?.optBoolean("stale")==true))Text("暂无账号额度",color=usageMuted,fontSize=12.sp)
            if(!hasWindows&&quotaStatus.refreshing&&!(nativeIsAgy(s.harness)&&quotaStatus.sampledAtMillis!=null))Text(quotaRefreshingText(quotaStatus.sampledAtMillis),color=usageMuted,fontSize=12.sp)
            quotaStatus.notice?.let{Text(it,color=usageMuted,fontSize=12.sp)}
        }
        if((providerSources?.length()?:0)>0&&(windows?.length()?:0)==0&&s.harness!="zcode"){
            // Pi and other supplier-backed harnesses have no own account window;
            // without this row the panel would show supplier balances with no
            // harness name at all.
            Row(Modifier.fillMaxWidth().heightIn(min=24.dp).testTag("usageHarnessHeading"),verticalAlignment=Alignment.CenterVertically){
                NativeHarnessIcon(s.harness,Modifier.padding(end=7.dp).size(17.dp),usageMuted)
                Text("${usageHarnessLabel(s.harness)} · 供应商额度",fontSize=13.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
            }
        }
        (0 until (providerSources?.length()?:0)).forEach{index->
            providerSources?.optJSONObject(index)?.let{source->
                key(source.optString("source")){
                    val sourceRefreshing=quotaSourceRefreshing(source,s.usageLoading)
                    NativeZcodeUsageQuota(quotaForDisplay(source,sourceRefreshing),s.usageLoading||sourceRefreshing,source.optString("label").ifBlank{source.optString("source")})
                }
            }
        }
        if(!anyProviderRefreshing)providerQuotas?.optString("error")?.takeIf{it.isNotBlank()}?.let{Text(it,fontSize=12.sp,color=usageMuted)}
        if(data!=null){
            if(hasQuotaTrend||showRangeTabs)DashboardCard{
                if(hasQuotaTrend){
                    val series=if(inlinePoints.isNotEmpty()){
                        if(nativeIsAgy(s.harness))agyGroups.flatMap{group->
                            group.items.mapNotNull{item->
                                val id=agyJsonText(item.raw,"seriesId").takeIf{it.isNotBlank()}?:return@mapNotNull null
                                val label=item.name.takeIf{it.isNotBlank()}?:(group.title+" · "+agyPeriodLabel(item.window,item.durationMins))
                                QuotaSeries(id,label)
                            }
                        } else listOf(QuotaSeries("300","5h 额度"),QuotaSeries("10080","7d 额度"))
                    }else fallbackHistory?.series.orEmpty()
                    QuotaTrendChart(effectivePoints,displayedWindow.first,displayedWindow.second,displayedWindow.third,series,headerControl=if(showRangeTabs)rangeTabs else null)
                }else{
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                        ModernIcon(R.drawable.ic_lucide_gauge,null,Modifier.size(16.dp),MaterialTheme.colors.primary)
                        Text("配额剩余趋势",Modifier.padding(start=6.dp),fontSize=16.sp,fontWeight=FontWeight.SemiBold)
                    }
                    rangeTabs()
                    Box(Modifier.fillMaxWidth().height(144.dp),contentAlignment=Alignment.Center){
                        Text(if(s.usageLoading)"正在读取趋势数据…" else "当前时间范围暂无采样记录",fontSize=13.sp,color=usageMuted)
                    }
                }
                data.optString("quotaTrendError").takeIf{it.isNotBlank()}?.let{Text(it,fontSize=11.sp,color=usageMuted)}
            }
            if(s.harness=="codex")NativeCreditBalance(quota?.optJSONObject("credits"),data.optJSONArray("creditTrend"),quota?.optJSONObject("subscriptionEstimate"),start,now,s.usageDataDays)
        }else if(showRangeTabs){
            rangeTabs()
        }
        if(s.usageError.isNotBlank())Text(s.usageError,color=MaterialTheme.colors.error,fontSize=13.sp)
        if(!s.connected)Text("连接电脑后查看用量",color=usageMuted,fontSize=13.sp)
        TextButton(onClick={vm.loadUsage(refreshQuota=true)},enabled=s.connected&&!s.usageLoading,modifier=Modifier.fillMaxWidth().heightIn(min=48.dp)){
            Icon(androidx.compose.ui.res.painterResource(R.drawable.ic_lucide_rotate_cw),null,Modifier.size(15.dp))
            Text("刷新用量",Modifier.padding(start=6.dp),fontSize=13.sp)
        }
    }
}

private data class QuotaGridCellData(val title:String,val resetText:String,val remaining:Double?)

@Composable private fun QuotaWindowGrid(items:List<QuotaGridCellData>){
    Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        items.chunked(2).forEach{pair->
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                pair.forEach{cell->
                    QuotaWindowBalanceCell(cell.title,cell.resetText,cell.remaining,Modifier.weight(1f))
                }
                if(pair.size==1){
                    Spacer(Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable private fun QuotaWindowBalanceCell(title:String,resetText:String,remaining:Double?,modifier:Modifier=Modifier){
    Column(
        modifier.clip(Radius.Inset).background(MaterialTheme.colors.onSurface.copy(alpha=0.035f)).padding(horizontal=10.dp,vertical=10.dp),
        verticalArrangement=Arrangement.spacedBy(5.dp)
    ){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
            Text(title,Modifier.weight(1f),fontSize=12.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
            Text(remaining?.let{"${it.toInt()}%"}?:"—",fontSize=16.sp,fontWeight=FontWeight.SemiBold,letterSpacing=(-0.3).sp,color=if(remaining!=null&&remaining<10)MaterialTheme.colors.error else MaterialTheme.colors.onSurface,maxLines=1)
        }
        if(remaining!=null){
            LinearProgressIndicator((remaining/100).toFloat(),Modifier.fillMaxWidth().height(5.dp).clip(CircleShape),
                color=if(remaining<10)MaterialTheme.colors.error else MaterialTheme.colors.primary,backgroundColor=MaterialTheme.colors.onSurface.copy(alpha=0.065f))
        }else{
            Spacer(Modifier.height(5.dp))
        }
        Text(resetText,fontSize=10.sp,color=usageMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}

internal data class QuotaPoint(val at:Long,val durationMins:Int,val remaining:Float,val seriesId:String=durationMins.toString())
internal data class QuotaSeries(val id:String,val name:String)
private const val QUOTA_TREND_MAX_GAP=30*60000L
private fun nearestQuotaTime(timeline:List<Long>,at:Double):Long?{
    if(timeline.isEmpty())return null
    val found=timeline.binarySearch(at.toLong())
    if(found>=0)return timeline[found]
    val insertion=-found-1
    val before=timeline.getOrNull(insertion-1)?:return timeline.first()
    val after=timeline.getOrNull(insertion)?:return before
    return if(at-before<=after-at)before else after
}
private fun quotaPointAt(series:List<QuotaPoint>,at:Long):QuotaPoint?{
    val found=series.binarySearchBy(at){it.at}
    val point=series.getOrNull(if(found>=0)found else -found-2)
    // Match the step curve: use the value already recorded at this time,
    // and leave gaps blank rather than carrying a stale value across them.
    return point?.takeIf{at-it.at<=QUOTA_TREND_MAX_GAP}
}

internal data class QuotaHistorySampleRow(val at:Long,val sourceId:String,val accountId:String,val key:String,val label:String,val remainingPercent:Double,val resetsAt:String,val status:String)
internal data class QuotaHistoryPayload(val points:List<QuotaPoint>,val series:List<QuotaSeries>,val rows:List<QuotaHistorySampleRow>,val note:String)
internal fun parseQuotaHistoryPayload(data:JSONObject,agyAccountId:String?=null,range:LongRange?=null):QuotaHistoryPayload{
    val seriesNames=LinkedHashMap<String,String>()
    val points=mutableListOf<QuotaPoint>()
    val rows=mutableListOf<QuotaHistorySampleRow>()
    val rawPoints=data.optJSONArray("points")
    for(index in 0 until (rawPoints?.length()?:0)){
        val point=rawPoints?.optJSONObject(index)?:continue
        val at=parseQuotaInstantMillis(point.optString("at"))?:continue
        if(range!=null&&at !in range)continue
        val sourceId=point.optString("sourceId")
        val accountId=point.optString("accountId").takeUnless{it=="null"}.orEmpty()
        if(agyAccountId!=null&&(sourceId!="agy"||accountId!=agyAccountId))continue
        val status=point.optString("status").ifBlank{"fresh"}
        val windows=point.optJSONArray("windows")?:continue
        for(w in 0 until windows.length()){
            val item=windows.optJSONObject(w)?:continue
            if(agyAccountId!=null&&!isAgyGeminiPool(agyJsonText(item,"poolId")))continue
            val remaining=item.optDouble("remainingPercent",Double.NaN).takeIf{it.isFinite()&&it in 0.0..100.0}?:continue
            val rawKey=item.optString("key").takeUnless{it=="null"}.orEmpty().ifBlank{item.optString("label").ifBlank{"quota"}}
            val label=item.optString("label").takeUnless{it=="null"}.orEmpty().ifBlank{rawKey}
            val duration=item.optInt("durationMins",0)
            seriesNames.putIfAbsent(rawKey,label)
            points.add(QuotaPoint(at,duration,remaining.toFloat(),rawKey))
            rows.add(QuotaHistorySampleRow(at,sourceId,accountId,rawKey,label,remaining,item.optString("resetsAt").takeUnless{it=="null"}.orEmpty(),status))
        }
    }
    return QuotaHistoryPayload(points,seriesNames.entries.map{QuotaSeries(it.key,it.value)},rows.sortedByDescending{it.at},data.optString("note").takeUnless{it=="null"}.orEmpty())
}
internal fun quotaHistoryRange(days:Int):Pair<Long,Long>{
    val count=days.coerceIn(1,90)
    val end=System.currentTimeMillis()
    val start=if(count==1)java.util.Calendar.getInstance().apply{set(java.util.Calendar.HOUR_OF_DAY,0);set(java.util.Calendar.MINUTE,0);set(java.util.Calendar.SECOND,0);set(java.util.Calendar.MILLISECOND,0)}.timeInMillis else end-count*86400000L
    return start to end
}
@Composable internal fun QuotaHistoryBody(payload:QuotaHistoryPayload,days:Int,selectedSeries:String,onSelectSeries:(String)->Unit){
    val (start,end)=remember(days,payload){quotaHistoryRange(days)}
    val visibleSeries=remember(payload.series,selectedSeries){
        if(selectedSeries=="all"||payload.series.none{it.id==selectedSeries})payload.series
        else payload.series.filter{it.id==selectedSeries}
    }
    val visiblePoints=remember(payload.points,visibleSeries){
        val ids=visibleSeries.map{it.id}.toSet()
        payload.points.filter{it.seriesId in ids}
    }
    if(payload.series.size>1){
        ConsoleFilterPicker("筛选指标",if(payload.series.any{it.id==selectedSeries})selectedSeries else "all",listOf("all" to "全部指标 (${payload.series.size})")+payload.series.map{it.id to it.name},onSelectSeries)
    }
    if(visibleSeries.isNotEmpty()&&visiblePoints.isNotEmpty()){
        QuotaTrendChart(visiblePoints,start,end,days,visibleSeries)
    }else{
        Text("该时段暂无采集记录",fontSize=12.sp,color=usageMuted)
    }
    if(payload.note.isNotBlank())Text(payload.note,fontSize=11.sp,color=usageMuted)
    val visibleRows=remember(payload.rows,visibleSeries){
        val ids=visibleSeries.map{it.id}.toSet()
        payload.rows.filter{it.key in ids}.take(40)
    }
    if(visibleRows.isNotEmpty()){
        val timeFmt=remember{SimpleDateFormat("M/d HH:mm",Locale.getDefault())}
        Column(verticalArrangement=Arrangement.spacedBy(6.dp)){
            Text("近期采样明细（最近 ${visibleRows.size} 条）",fontSize=12.sp,fontWeight=FontWeight.SemiBold)
            visibleRows.forEach{row->
                Row(Modifier.fillMaxWidth().clip(Radius.Inset).background(MaterialTheme.colors.onSurface.copy(alpha=.03f)).padding(horizontal=10.dp,vertical=7.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                        Text(row.label,fontSize=12.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
                        Text(timeFmt.format(Date(row.at))+(if(row.status=="stale")" · 上次记录" else ""),fontSize=10.sp,color=usageMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    Text("${row.remainingPercent.toInt()}%",fontSize=14.sp,fontWeight=FontWeight.SemiBold,color=if(row.remainingPercent<10)MaterialTheme.colors.error else MaterialTheme.colors.onSurface,maxLines=1,overflow=TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable internal fun QuotaTrendChart(points:List<QuotaPoint>,start:Long,end:Long,days:Int,series:List<QuotaSeries> = listOf(QuotaSeries("300","5h 额度"),QuotaSeries("10080","7d 额度")),headerControl:(@Composable ()->Unit)?=null){
    val groups=remember(points,series){series.map{definition->points.filter{it.seriesId==definition.id}.associateBy{it.at}.values.sortedBy{it.at}}}
    val timeline=remember(groups){groups.flatten().map{it.at}.distinct().sorted()}
    val palette=listOf(AppColor.ChartPurple,MaterialTheme.colors.primary,Color(0xFFCE8744),Color(0xFF449F85),Color(0xFF2B6CB0),Color(0xFFC53030),Color(0xFF0891B2),Color(0xFFD97706),Color(0xFF4F46E5),Color(0xFF0D9488))
    val colors=series.indices.map{palette[it%palette.size]}
    val guide=MaterialTheme.colors.onSurface.copy(alpha=0.07f)
    var selectedAt by remember(points,start,end){mutableStateOf<Long?>(null)}
    val selection=remember(selectedAt,groups){selectedAt?.let{at->groups.map{quotaPointAt(it,at)}}}
    val touchPosition=remember(points,start,end){mutableStateOf(Offset.Zero)}
    var legendExpanded by remember(series){mutableStateOf(false)}
    val legendIndices=remember(series,legendExpanded){
        if(series.size<=6||legendExpanded)series.indices.toList() else series.indices.take(6)
    }
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(R.drawable.ic_lucide_gauge,null,Modifier.size(16.dp),MaterialTheme.colors.primary)
        Text("配额剩余趋势",Modifier.padding(start=6.dp),fontSize=16.sp,fontWeight=FontWeight.SemiBold)
    }
    headerControl?.invoke()
    legendIndices.chunked(2).forEach{indices->
    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
        indices.forEach{index->
            Row(Modifier.weight(1f),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                Box(Modifier.size(7.dp).clip(CircleShape).background(colors[index]))
                Text(series[index].name,fontSize=12.sp,color=usageMuted,maxLines=1,overflow=TextOverflow.Ellipsis,modifier=Modifier.weight(1f))
                Text(groups[index].lastOrNull()?.let{"${it.remaining.toInt()}%"}?:"—",fontSize=13.sp,fontWeight=FontWeight.SemiBold)
            }
        }
        if(indices.size==1)Spacer(Modifier.weight(1f))
    }
    }
    Row(Modifier.fillMaxWidth()){
        Column(Modifier.width(36.dp).height(144.dp),verticalArrangement=Arrangement.SpaceBetween){
            listOf("100%","50%","0%").forEach{Text(it,fontSize=10.sp,color=usageMuted)}
        }
        Box(Modifier.weight(1f).height(144.dp)){
        Canvas(Modifier.fillMaxSize().testTag("quota-trend").semantics{contentDescription="配额剩余趋势，按住或横向滑动查看明细"}
            .nativeChartPress(Triple(points,start,end),{position,size->
                touchPosition.value=position
                val at=start.toDouble()+(position.x/size.width.coerceAtLeast(1)).coerceIn(0f,1f).toDouble()*(end-start)
                selectedAt=nearestQuotaTime(timeline,at)
            },{selectedAt=null})){
            val width=size.width;val height=size.height;val span=(end-start).coerceAtLeast(1L).toFloat()
            val padY=4.dp.toPx();val plotH=(height-padY*2).coerceAtLeast(1f)
            fun yFor(remaining:Float)=padY+(1f-remaining.coerceIn(0f,100f)/100f)*plotH
            listOf(0f,0.5f,1f).forEach{val ly=padY+plotH*it;drawLine(guide,Offset(0f,ly),Offset(width,ly),1.dp.toPx())}
            groups.forEachIndexed{index,seriesPoints->
                val path=Path();var prior:QuotaPoint?=null
                if(seriesPoints.size==1){
                    val single=seriesPoints.first()
                    val y=yFor(single.remaining)
                    val x=((single.at-start)/span*width).coerceIn(0f,width)
                    drawLine(colors[index].copy(alpha=.4f),Offset(0f,y),Offset(width,y),strokeWidth=1.2.dp.toPx(),pathEffect=PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(),4.dp.toPx())))
                    drawCircle(colors[index],3.5.dp.toPx(),Offset(x,y))
                }else{
                    seriesPoints.forEach{point->
                        val x=((point.at-start)/span*width).coerceIn(0f,width);val y=yFor(point.remaining)
                        val previous=prior
                        if(previous!=null&&point.at-previous.at<=QUOTA_TREND_MAX_GAP){
                            val previousY=yFor(previous.remaining)
                            path.lineTo(x,previousY);path.lineTo(x,y)
                        }else{
                            if(previous!=null)drawLine(colors[index].copy(alpha=.55f),
                                Offset(((previous.at-start)/span*width).coerceIn(0f,width),yFor(previous.remaining)),Offset(x,y),
                                strokeWidth=1.5.dp.toPx(),pathEffect=PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(),4.dp.toPx())))
                            path.moveTo(x,y)
                            drawCircle(colors[index],2.5.dp.toPx(),Offset(x,y))
                        }
                        prior=point
                    }
                    drawPath(path,colors[index],style=Stroke(2.dp.toPx()))
                    seriesPoints.lastOrNull()?.let{drawCircle(colors[index],3.dp.toPx(),Offset(((it.at-start)/span*width).coerceIn(0f,width),yFor(it.remaining)))}
                }
            }
            selectedAt?.let{at->val x=((at-start)/span*width).coerceIn(0f,width)
                drawLine(guide,Offset(x,padY),Offset(x,padY+plotH),1.dp.toPx())
                selection?.forEachIndexed{index,point->point?.let{
                    drawCircle(colors[index],4.dp.toPx(),Offset(x,yFor(it.remaining)))
                }}
            }
        }
        selectedAt?.let{at->ChartCallout(touchPosition){
            Column(Modifier.padding(horizontal=10.dp,vertical=8.dp).testTag("quotaSelection"),verticalArrangement=Arrangement.spacedBy(3.dp)){
                Text(SimpleDateFormat("M/d HH:mm",Locale.getDefault()).format(Date(at)),fontSize=10.sp,color=usageMuted)
                series.forEachIndexed{index,definition->
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                        Box(Modifier.size(6.dp).clip(CircleShape).background(colors[index]))
                        Text(definition.name,fontSize=12.sp,color=usageMuted,modifier=Modifier.weight(1f),maxLines=1,overflow=TextOverflow.Ellipsis)
                        Text(selection?.getOrNull(index)?.let{"${it.remaining.toInt()}%"}?:"—",fontSize=12.sp,fontWeight=FontWeight.Medium)
                    }
                }
            }
        }}
        }
    }
    val tickFormat=SimpleDateFormat(if(days==1)"HH:mm" else "M/d",Locale.getDefault())
    Row(Modifier.fillMaxWidth().padding(start=36.dp),horizontalArrangement=Arrangement.SpaceBetween){
        (0..3).forEach{tick->Text(tickFormat.format(Date(start+(end-start)*tick/3)),fontSize=10.sp,color=usageMuted,maxLines=1,overflow=TextOverflow.Ellipsis)}
    }
    if(series.size>6){
        TextButton(onClick={legendExpanded=!legendExpanded},modifier=Modifier.heightIn(min=48.dp),contentPadding=PaddingValues(0.dp)){
            Text(if(legendExpanded)"收起图例" else "显示全部 ${series.size} 项图例",fontSize=11.sp)
        }
    }
    if(points.isEmpty())Text("暂无历史记录",fontSize=11.sp,color=usageMuted)
}
