package com.localcodex.control
import com.localcodex.control.NativeThemeSurface as Surface

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class NativeSubagentCloseState(val thread:ThreadRecord?=null,val busy:Boolean=false,val confirmStop:Boolean=false,val message:String="",val error:String="")
internal fun JSONObject.accountText(key:String)=if(isNull(key))"" else optString(key)
internal fun JSONObject.accountRows(key:String):List<JSONObject>{val a=optJSONArray(key)?:return emptyList();return (0 until a.length()).mapNotNull{a.optJSONObject(it)}}
private val accountServices=listOf("codex" to "Codex","agy" to "AGY / Antigravity","claude" to "Claude Code")

internal data class AccountQuotaWindowData(val label:String,val remainingPercent:Double,val resetsAt:String="")

private fun compactWindowLabel(name:String,window:String="",durationSecs:Long=0):String=when{
    durationSecs in 1..21600||Regex("5\\s*h|5\\s*小时",RegexOption.IGNORE_CASE).containsMatchIn("$name $window")->"5h"
    durationSecs>=500000||Regex("7\\s*d|weekly|周|7\\s*天",RegexOption.IGNORE_CASE).containsMatchIn("$name $window")->"7d"
    name.isNotBlank()->name.take(16)
    window.isNotBlank()->window.take(16)
    else->"额度"
}

private fun formatResetHint(raw:String,epochSecs:Long=0L):String{
    val millis=when{
        epochSecs>0L->epochSecs*1000L
        raw.isNotBlank()->raw.toLongOrNull()?.let{if(it>1_000_000_000_000L)it else it*1000L}
            ?:runCatching{java.time.Instant.parse(raw).toEpochMilli()}.getOrNull()
        else->null
    }?:return ""
    if(millis<=System.currentTimeMillis())return "已重置"
    return SimpleDateFormat("M/d HH:mm",Locale.getDefault()).format(Date(millis))+" 重置"
}

private fun formatRelativeTime(iso:String):String{
    if(iso.isBlank())return ""
    val millis=runCatching{java.time.Instant.parse(iso).toEpochMilli()}.getOrNull()?:return ""
    val mins=((System.currentTimeMillis()-millis)/60000L).coerceAtLeast(0L)
    return when{
        mins<1->"刚刚"
        mins<60->"${mins} 分钟前"
        mins<1440->"${mins/60} 小时前"
        else->SimpleDateFormat("M/d HH:mm",Locale.getDefault()).format(Date(millis))
    }
}

internal fun parseAccountQuotaWindows(account:JSONObject,service:String):List<AccountQuotaWindowData>{
    if(service=="codex"){
        return listOf("primary" to 18000L,"secondary" to 604800L).mapNotNull{(key,fallbackSecs)->
            val w=account.optJSONObject(key)?:return@mapNotNull null
            val remaining=when{
                w.has("remainingPercent")->w.optDouble("remainingPercent",Double.NaN)
                w.has("usedPercent")->100.0-w.optDouble("usedPercent",Double.NaN)
                else->Double.NaN
            }.takeIf{it.isFinite()}?.coerceIn(0.0,100.0)?:return@mapNotNull null
            val secs=w.optLong("limitWindowSeconds",fallbackSecs).takeIf{it>0}?:fallbackSecs
            val resetRaw=w.accountText("resetsAt").ifBlank{w.accountText("resetAt")}
            val resetEpoch=w.optLong("resetAt",0L).takeIf{it>0L}?:w.optLong("resetsAt",0L)
            AccountQuotaWindowData(compactWindowLabel("","",secs),remaining,formatResetHint(resetRaw,resetEpoch))
        }
    }
    val rawWindows=account.accountRows("windows")
    if(rawWindows.isEmpty())return emptyList()
    val seen=LinkedHashMap<String,AccountQuotaWindowData>()
    rawWindows.forEach{w->
        val pct=w.optDouble("remainingPercent",Double.NaN).takeIf{it.isFinite()}?.coerceIn(0.0,100.0)?:return@forEach
        val label=compactWindowLabel(w.accountText("name"),w.accountText("window"))
        val dedupeKey="$label:${pct.toInt()}"
        seen.putIfAbsent(dedupeKey,AccountQuotaWindowData(label,pct,formatResetHint(w.accountText("resetsAt"))))
    }
    return seen.values.take(4).toList()
}

@Composable private fun AccountAvatar(label:String,highlight:Boolean=false){
    val ch=label.trim().substringBefore('@').take(1).uppercase().ifBlank{"?"}
    val bg=if(highlight)MaterialTheme.colors.primary.copy(alpha=.14f) else MaterialTheme.colors.onSurface.copy(alpha=.07f)
    val fg=if(highlight)MaterialTheme.colors.primary else MaterialTheme.colors.onSurface.copy(alpha=.72f)
    Box(Modifier.size(34.dp).clip(CircleShape).background(bg),contentAlignment=Alignment.Center){
        Text(ch,fontSize=14.sp,fontWeight=FontWeight.SemiBold,color=fg)
    }
}

@Composable private fun AccountBadgePill(text:String,tone:Color){
    Text(
        text,
        Modifier.clip(Radius.Inset).background(tone.copy(alpha=.12f)).padding(horizontal=7.dp,vertical=2.dp),
        fontSize=11.sp,fontWeight=FontWeight.SemiBold,color=tone,maxLines=1
    )
}

@Composable private fun AccountQuotaBars(windows:List<AccountQuotaWindowData>,updatedAt:String=""){
    if(windows.isEmpty())return
    Column(Modifier.fillMaxWidth().clip(Radius.Inset).background(MaterialTheme.colors.onSurface.copy(alpha=.035f)).padding(horizontal=10.dp,vertical=8.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
        windows.chunked(2).forEach{pair->
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(10.dp)){
                pair.forEach{w->
                    val pct=w.remainingPercent.coerceIn(0.0,100.0)
                    val tone=when{pct<=5.0->AppColor.StatusError;pct<=25.0->AppColor.StatusWarning;else->AppColor.StatusOk}
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)){
                        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically){
                            Text(w.label,fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.68f),maxLines=1,overflow=TextOverflow.Ellipsis,modifier=Modifier.weight(1f))
                            Text("${pct.toInt()}%",fontSize=11.sp,fontWeight=FontWeight.SemiBold,color=tone)
                        }
                        LinearProgressIndicator(
                            progress=(pct/100.0).toFloat(),
                            modifier=Modifier.fillMaxWidth().height(5.dp).clip(CircleShape),
                            color=tone,
                            backgroundColor=MaterialTheme.colors.onSurface.copy(alpha=.08f)
                        )
                        if(w.resetsAt.isNotBlank())Text(w.resetsAt,fontSize=10.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.52f),maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                }
                if(pair.size==1)Spacer(Modifier.weight(1f))
            }
        }
        val ago=formatRelativeTime(updatedAt)
        if(ago.isNotBlank())Text("更新于 $ago",fontSize=10.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.5f))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable internal fun NativeAccountActions(modifier:Modifier=Modifier,content:@Composable ()->Unit){
    FlowRow(modifier,horizontalArrangement=Arrangement.spacedBy(8.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){content()}
}

@Composable internal fun NativeAgyQuotaAccountSwitch(vm:NativeViewModel,label:String="切换账号",modifier:Modifier=Modifier,initialTarget:String="cli",fixedTarget:String?=null,onSwitched:()->Unit={}){
    NativeQuotaAccountSwitch(vm,service="agy",label=label,modifier=modifier,initialTarget=initialTarget,fixedTarget=fixedTarget,onSwitched=onSwitched)
}

@Composable internal fun NativeQuotaAccountSwitch(
    vm:NativeViewModel,
    service:String,
    label:String="切换账号",
    modifier:Modifier=Modifier,
    initialTarget:String="cli",
    fixedTarget:String?=null,
    onSwitched:()->Unit={},
){
    var open by rememberSaveable(service){mutableStateOf(false)}
    var openedResult by remember(service){mutableStateOf<JSONObject?>(null)}
    var selectedTarget by rememberSaveable(service,initialTarget,fixedTarget){mutableStateOf(fixedTarget?:initialTarget)}
    val connected=vm.state.connected
    val address=vm.state.address
    val current=vm.accountsState.takeIf{it.service==service}
    val loading=current?.loading==true
    val switching=current?.busy=="quick-switch"||current?.busy=="switch"||current?.busy=="switch-preview"
    val latestSwitched by rememberUpdatedState(onSwitched)
    DisposableEffect(open,address,connected,service){
        if(open&&connected)vm.loadAccounts(service)
        onDispose{if(open)vm.cancelAccountRead(service)}
    }
    LaunchedEffect(open,current?.result){
        if(open&&current?.result!==openedResult&&current?.result?.optBoolean("switched")==true){
            open=false
            latestSwitched()
        }
    }
    val buttonTag=if(service=="agy")"switchAgyQuotaAccount" else "switchQuotaAccount:$service"
    TextButton(onClick={openedResult=current?.result;open=true},enabled=connected&&vm.accountsState.busy.isBlank(),contentPadding=PaddingValues(horizontal=8.dp),modifier=modifier.testTag(buttonTag)){
        Text("$label ▾",fontSize=12.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
    if(!open)return
    val dismiss={if(!switching){vm.dismissAccountConfirmation();open=false}}
    val sheetTitle=if(service=="agy")"切换 AGY 账号" else "切换 Codex 账号"
    Sheet(title=sheetTitle,close=dismiss,dismissEnabled=!switching){
        Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(12.dp)){
            val targets=remember(current?.data){current?.data?.accountRows("targets").orEmpty().filter{it.optBoolean("available")}}
            if(service=="agy"&&fixedTarget==null&&targets.size>1){
                StatisticsTabStrip(targets.map{it.accountText("id") to it.accountText("name").replace("Antigravity ","AGY ")},selectedTarget,{selectedTarget=it})
            }
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.SpaceBetween){
                val identity=if(service=="agy"){
                    current?.data?.optJSONObject(if(selectedTarget=="desktop")"desktop" else "current")?.accountText("email").orEmpty()
                }else{
                    current?.data?.accountText("email").orEmpty()
                }
                Text(
                    if(identity.isNotBlank())"当前：$identity" else if(!connected)"连接电脑后切换账号" else "选择要切换的账号",
                    fontSize=12.sp,color=if(!connected)MaterialTheme.colors.error else MaterialTheme.colors.onSurface.copy(alpha=.65f),
                    maxLines=1,overflow=TextOverflow.Ellipsis,modifier=Modifier.weight(1f)
                )
                TextButton(onClick={vm.loadAccounts(service)},enabled=connected&&!loading&&!switching,contentPadding=PaddingValues(horizontal=8.dp)){
                    Text(if(loading)"读取中…" else "刷新",fontSize=12.sp)
                }
            }
            current?.error?.takeIf{it.isNotBlank()}?.let{err->
                Surface(shape=Radius.Inset,color=AppColor.StatusError.copy(alpha=.10f)){
                    Text(err,Modifier.fillMaxWidth().padding(10.dp),color=AppColor.StatusError,fontSize=12.sp)
                }
            }
            val rows=current?.data?.accountRows("items").orEmpty()
            if(loading&&rows.isEmpty()){
                Row(Modifier.fillMaxWidth().padding(vertical=18.dp),horizontalArrangement=Arrangement.Center,verticalAlignment=Alignment.CenterVertically){
                    CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp)
                    Spacer(Modifier.width(10.dp))
                    Text("正在读取账号与额度…",fontSize=13.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.7f))
                }
            }else if(rows.isEmpty()){
                Text(if(service=="codex")"电脑上没有已保存的 Codex 账号，请先在电脑端保存。" else "尚未保存账号",fontSize=13.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.65f))
            }else{
                rows.forEach{account->
                    val id=account.accountText("id")
                    val email=account.accountText("email").ifBlank{account.accountText("alias")}.ifBlank{account.accountText("name")}.ifBlank{"账号"}
                    val active=if(service=="agy")account.optBoolean(when(selectedTarget){"desktop"->"desktopActive";"acp"->"acpActive";else->"active"}) else account.optBoolean("active")
                    val disabled=account.optBoolean("disabled")
                    val targetReady=if(service=="agy")targets.any{it.accountText("id")==selectedTarget} else true
                    val rowKey=if(service=="agy")"$selectedTarget:$id" else id
                    val rowBusy=switching&&current?.switchingKey==rowKey
                    val canTap=connected&&targetReady&&!active&&!disabled&&!switching&&id!="current"
                    val windows=remember(account,service){parseAccountQuotaWindows(account,service)}
                    val updatedAt=account.accountText("quotaUpdatedAt").ifBlank{account.accountText("updatedAt")}
                    val triggerSwitch={
                        if(canTap){
                            val payload=if(service=="agy")JSONObject().put("accountId",id).put("target",selectedTarget) else JSONObject().put("id",id)
                            vm.quickSwitchAccount(service,payload,itemKey=rowKey)
                        }
                    }
                    Surface(
                        shape=Radius.Section,
                        color=if(active)MaterialTheme.colors.primary.copy(alpha=.06f) else MaterialTheme.colors.surface
                    ){
                        Column(
                            Modifier.fillMaxWidth().then(if(canTap)Modifier.clickable{triggerSwitch()} else Modifier).padding(12.dp).testTag(if(service=="agy")"agyQuotaAccount:$id" else "codexQuotaAccount:$id"),
                            verticalArrangement=Arrangement.spacedBy(8.dp)
                        ){
                            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)){
                                AccountAvatar(email,highlight=active)
                                Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                                    Text(email,fontSize=14.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
                                    val meta=listOfNotNull(
                                        account.accountText("plan").takeIf{it.isNotBlank()},
                                        account.accountText("workspace").takeIf{it.isNotBlank()},
                                        if(disabled)"已停用" else null
                                    ).joinToString(" · ")
                                    if(meta.isNotBlank())Text(meta,fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f),maxLines=1,overflow=TextOverflow.Ellipsis)
                                }
                                if(rowBusy){
                                    CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp)
                                }else if(active){
                                    AccountBadgePill("当前",AppColor.StatusOk)
                                }else if(!disabled){
                                    OutlinedButton(onClick=triggerSwitch,enabled=canTap,contentPadding=PaddingValues(horizontal=12.dp,vertical=4.dp),modifier=Modifier.heightIn(min=32.dp)){
                                        Text("切换",fontSize=12.sp)
                                    }
                                }
                            }
                            if(windows.isNotEmpty())AccountQuotaBars(windows,updatedAt)
                        }
                    }
                }
            }
        }
    }
}

@Composable internal fun NativeAccountsRoute(vm:NativeViewModel,back:()->Unit){
    var service by rememberSaveable{mutableStateOf("")}
    var codexTab by rememberSaveable{mutableStateOf("accounts")}
    var claudeTab by rememberSaveable{mutableStateOf("accounts")}
    val active=LocalManagementPageActive.current
    val connected=vm.state.connected
    val effectiveService=when(service){
        "codex"->if(codexTab=="relay")"codex-relay" else "codex"
        "claude"->if(claudeTab=="profile")"claude-profile" else "claude"
        else->service
    }
    DisposableEffect(effectiveService,connected,active){
        if(effectiveService.isNotBlank()&&effectiveService !in listOf("codex-relay","claude-profile","opencode","pi","profiles")&&connected&&active)vm.loadAccounts(effectiveService)
        onDispose{vm.cancelAccountRead(effectiveService)}
    }
    val resetOrBack={if(service.isBlank())back() else service=""}
    val codexHeader:@Composable ()->Unit={
        Box(Modifier.fillMaxWidth().padding(horizontal=16.dp,vertical=8.dp)){
            StatisticsTabStrip(listOf("accounts" to "账号","relay" to "中转与模型"),codexTab,{codexTab=it})
        }
    }
    val claudeHeader:@Composable ()->Unit={
        Box(Modifier.fillMaxWidth().padding(horizontal=16.dp,vertical=8.dp)){
            StatisticsTabStrip(listOf("accounts" to "账号","profile" to "中转配置"),claudeTab,{claudeTab=it})
        }
    }
    when(effectiveService){
        "codex-relay"->NativeRelayConfiguration(vm,back=resetOrBack,title="Codex",header=codexHeader)
        "claude-profile"->NativeClaudeConfiguration(vm,back=resetOrBack,title="Claude Code",header=claudeHeader)
        "opencode"->NativeOpenCodeConfiguration(vm){service=""}
        "pi"->NativePiProviderManagement(vm){service=""}
        "profiles"->NativeHarnessManagement(vm){service=""}
        else->NativeAccountsContent(vm.accountsState,effectiveService,connected,{target->
            when(target){
                "codex"->{codexTab="accounts";service="codex"}
                "claude"->{claudeTab="accounts";service="claude"}
                else->service=target
            }
        },resetOrBack,{vm.loadAccounts(effectiveService)},{action,body->vm.accountAction(effectiveService,action,body)},{body,key->vm.quickSwitchAccount(effectiveService,body,key)},vm::dismissAccountConfirmation,
            header=when(effectiveService){"codex"->codexHeader;"claude"->claudeHeader;else->null})
    }
}

/** Which harness mark each account source wears; the icon set is shared, not new art. */
private fun harnessIdForService(service:String):String=when(service){
    "codex"->"codex"
    "agy"->"antigravity"
    "claude"->"claude"
    "deepseek"->"deepseek"
    "hermes"->"hermes"
    "pi"->"pi"
    "opencode"->"opencode"
    else->"codex"
}

private fun accountServiceSummary(service:String):String=when(service){
    "codex"->"账号、额度与中转模型"
    "agy"->"CLI 与桌面双账号 · 额度与分流"
    "claude"->"账号、额度与中转配置"
    "pi"->"供应商、模型与授权"
    "opencode"->"默认模型与配置"
    "hermes"->"供应商、密钥与默认模型"
    "deepseek"->"供应商、密钥与默认模型"
    else->"配置与状态"
}

/** A quiet navigation row: one icon, a name, a one-line state, one chevron. */
@Composable private fun AccountServiceRow(service:String,title:String,description:String,harness:String,divider:Boolean=false,onClick:()->Unit){
    if(divider)Divider(Modifier.padding(start=60.dp,end=16.dp),color=MaterialTheme.colors.onSurface.copy(alpha=.065f),thickness=.5.dp)
    Row(Modifier.fillMaxWidth().nativeSettingsRowClick(onClick=onClick).heightIn(min=60.dp).padding(start=14.dp,top=10.dp,end=12.dp,bottom=10.dp).testTag("accountService:$service"),verticalAlignment=Alignment.CenterVertically){
        NativeHarnessIcon(harness,Modifier.size(24.dp),NativeInk)
        Column(Modifier.weight(1f).padding(horizontal=12.dp),verticalArrangement=Arrangement.spacedBy(3.dp)){
            Text(title,fontSize=15.sp,lineHeight=20.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(description.isNotBlank())Text(description,fontSize=12.sp,lineHeight=16.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f),maxLines=1,overflow=TextOverflow.Ellipsis)
        }
        Icon(painterResource(R.drawable.ic_lucide_chevron_right),null,Modifier.size(16.dp),tint=NativeInk.copy(alpha=.30f))
    }
}

@Composable internal fun NativeAccountsContent(
    state:NativeAccountsState,
    service:String,
    connected:Boolean,
    navigate:(String)->Unit,
    back:()->Unit,
    refresh:()->Unit,
    action:(String,JSONObject)->Unit,
    quickSwitch:(JSONObject,String)->Unit={_,_->},
    dismissConfirmation:()->Unit,
    header:(@Composable ()->Unit)?=null,
){
    val current=state.takeIf{it.service==service}
    val loading=connected&&service.isNotBlank()&&(current==null||current.loading)
    val busy=loading||current?.busy?.isNotBlank()==true
    val pulse=rememberNativeRunningPulse(busy&&service.isNotBlank())
    NativeManagementPage(accountServices.firstOrNull{it.first==service}?.second?:when(service){"deepseek"->"DeepSeek Harness";"hermes"->"Hermes";else->"账号与模型"},"",back,modifier=Modifier.testTag("accountsPage:$service"),actions={
        if(service.isNotBlank())Box(Modifier.width(88.dp).height(48.dp).testTag("accountRefreshArea"),contentAlignment=Alignment.Center){
            if(busy)NativeRunningTitle(if(loading)"正在读取…" else "正在处理…",pulse,fontSize=13.sp)
            else ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新",refresh,enabled=connected,modifier=Modifier.fillMaxSize())
        }
    }){
        if(service.isBlank())NativeSettingsBody{
            NativeSettingsSection("常用助手"){
                NativeSettingsGroup{
                    accountServices.forEachIndexed{index,(id,name)->
                        AccountServiceRow(id,name,accountServiceSummary(id),harnessIdForService(id),index>0){navigate(id)}
                    }
                }
            }
            NativeSettingsSection("其他助手"){
                NativeSettingsGroup{
                    listOf("pi" to "Pi","opencode" to "OpenCode","hermes" to "Hermes","deepseek" to "DeepSeek Harness").forEachIndexed{index,(id,name)->
                        AccountServiceRow(id,name,accountServiceSummary(id),harnessIdForService(id),divider=index>0){navigate(id)}
                    }
                }
            }
            NativeSettingsGroup{
                NativeNavigationRow("其他 CLI 与桌面配置","Gemini CLI、Claude Desktop、Grok Build 等",R.drawable.ic_lucide_terminal,{navigate("profiles")})
            }
        }else{
            header?.invoke()
            Column(Modifier.weight(1f).fillMaxWidth().nativeManagementScroll(rememberScrollState()).padding(16.dp),verticalArrangement=Arrangement.spacedBy(12.dp)){
                if(!connected)Text("连接电脑后管理账号")
                current?.error?.takeIf{it.isNotBlank()}?.let{
                    Surface(shape=Radius.Inset,color=AppColor.StatusError.copy(alpha=.10f)){
                        Text(it,Modifier.fillMaxWidth().padding(10.dp).testTag("accountsError"),color=AppColor.StatusError,fontSize=13.sp)
                    }
                }
                current?.message?.takeIf{it.isNotBlank()}?.let{
                    Surface(shape=Radius.Inset,color=AppColor.StatusOk.copy(alpha=.10f)){
                        Text(it,Modifier.fillMaxWidth().padding(10.dp).testTag("accountsMessage"),color=AppColor.StatusOk,fontSize=13.sp)
                    }
                }
                val data=current?.data
                if(data!=null){
                    if(service in listOf("deepseek","hermes"))NativeModelAccountForm(data,current.result,connected&&!busy,action)
                    else NativeSavedAccounts(service,data,current.result,connected&&!busy,current.switchingKey,action,quickSwitch)
                }
            }
        }
    }
    current?.confirmation?.takeIf{service.isNotBlank()}?.let{preview->
        val allowed=preview.optBoolean("canSwitch",false)&&!preview.optBoolean("blocked")&&preview.accountText("planId").isNotBlank()
        NativeAlertDialog(onDismissRequest=dismissConfirmation,title={Text("确认切换账号")},text={Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
            Text(preview.accountText("label").ifBlank{preview.accountText("name").ifBlank{preview.accountText("email").ifBlank{"所选账号"}}})
            Text(preview.accountText("message").ifBlank{if(allowed)"切换后，新请求使用该账号。" else "仍有任务正在运行，请结束后重试。"})
        }},confirmButton={if(allowed)TextButton(onClick={action("switch",JSONObject().put("id",preview.accountText("id")).put("accountId",preview.accountText("accountId")).put("target",preview.accountText("target")).put("planId",preview.accountText("planId")))},modifier=Modifier.testTag("confirmAccountSwitch")){Text("切换到此账号")}},dismissButton={TextButton(onClick=dismissConfirmation){Text("取消")}})
    }
}

@Composable private fun NativeSavedAccounts(
    service:String,
    data:JSONObject,
    result:JSONObject?,
    enabled:Boolean,
    switchingKey:String,
    action:(String,JSONObject)->Unit,
    quickSwitch:(JSONObject,String)->Unit,
){
    var importName by remember(service){mutableStateOf("")}
    var importJson by remember(service){mutableStateOf("")}
    var showImport by remember(service){mutableStateOf(false)}
    var showExternal by remember(service){mutableStateOf(false)}
    var showIsolation by rememberSaveable(service){mutableStateOf(false)}
    var historyDays by rememberSaveable(service){mutableIntStateOf(7)}
    val current=data.optJSONObject("current")
    val identity=current?.accountText("identity").orEmpty().ifBlank{current?.accountText("email").orEmpty()}.ifBlank{data.accountText("email")}
    val desktopEmail=if(service=="agy")data.optJSONObject("desktop")?.accountText("email").orEmpty() else ""

    // 顶部精简状态与快捷操作栏：先把位置留给账号卡片，避免被长设置块挡住。
    Surface(shape=Radius.Section,color=MaterialTheme.colors.surface){
        Column(Modifier.fillMaxWidth().padding(12.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
                Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                    if(identity.isNotBlank())Text((if(service=="agy"&&data.has("desktop"))"CLI · " else "当前 · ")+identity,fontSize=13.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
                    if(desktopEmail.isNotBlank())Text("桌面 · $desktopEmail",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.68f),maxLines=1,overflow=TextOverflow.Ellipsis)
                    current?.accountText("usageReason")?.takeIf{it.isNotBlank()}?.let{Text(it,fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))}
                }
                if(service=="agy")OutlinedButton(onClick={action("refresh",JSONObject())},enabled=enabled,contentPadding=PaddingValues(horizontal=10.dp,vertical=4.dp),modifier=Modifier.heightIn(min=32.dp).testTag("refreshAgyQuota")){Text("刷新额度",fontSize=12.sp)}
            }
            if(service=="agy")NativeAccountActions{
                TextButton(onClick={action("import",JSONObject().put("source","current"))},enabled=enabled,contentPadding=PaddingValues(horizontal=8.dp,vertical=2.dp)){Text("保存当前账号",fontSize=12.sp)}
                TextButton(onClick={action("import",JSONObject().put("source","tools"))},enabled=enabled,contentPadding=PaddingValues(horizontal=8.dp,vertical=2.dp)){Text("从 Tools 导入",fontSize=12.sp)}
            }
            if(service=="claude"){
                OutlinedTextField(importName,{importName=it},label={Text("账号名称（可选）")},modifier=Modifier.fillMaxWidth(),singleLine=true)
                NativeAccountActions{
                    TextButton(onClick={action("import-current",JSONObject().put("name",importName.ifBlank{identity.ifBlank{"Claude 账号"}}))},enabled=enabled){Text("保存当前账号")}
                    TextButton(onClick={showImport=!showImport},enabled=enabled){Text("导入账号")}
                    TextButton(onClick={action("refresh",JSONObject().put("id","current"))},enabled=enabled){Text("刷新当前额度")}
                    TextButton(onClick={action("select",JSONObject().put("id","current"))},enabled=enabled){Text("当前账号历史")}
                }
                if(showImport){
                    OutlinedTextField(importJson,{importJson=it},label={Text("凭据 JSON")},visualTransformation=PasswordVisualTransformation(),modifier=Modifier.fillMaxWidth().heightIn(min=100.dp))
                    Button(onClick={action("import",JSONObject().put("name",importName.ifBlank{"导入的 Claude 账号"}).put("json",importJson))},enabled=enabled&&importJson.isNotBlank()){Text("导入并保存到电脑")}
                }
                val external=data.accountRows("externalProfiles")
                if(external.isNotEmpty()){
                    TextButton(onClick={showExternal=!showExternal},enabled=enabled){Text("从 CC Switch 导入（${external.size}）")}
                    if(showExternal)external.forEach{profile->TextButton(onClick={action("import-cc-switch",JSONObject().put("id",profile.accountText("id")).put("name",profile.accountText("name")))},enabled=enabled){Text(profile.accountText("name").ifBlank{profile.accountText("id")})}}
                }
            }
        }
    }

    val isolation=if(service=="agy")data.optJSONObject("isolation") else null
    val serverIsoEnabled=isolation?.optBoolean("enabled")?:data.has("desktop")
    val credExists=isolation?.optBoolean("credentialExists",true)?:true
    if(service=="agy"&&serverIsoEnabled&&!credExists){
        Surface(shape=Radius.Inset,color=AppColor.StatusWarning.copy(alpha=.10f)){
            Text("CLI 独立凭据尚未生成，点击下方任一账号「设为 CLI」即可完成初始化。",Modifier.fillMaxWidth().padding(10.dp),fontSize=12.sp,color=AppColor.StatusWarning)
        }
    }

    val rows=data.accountRows("items")
    if(rows.isEmpty())Text(if(service=="codex")"电脑上没有已保存的账号，请先在电脑登录并保存账号。" else "尚未保存账号",fontSize=13.sp)
    rows.forEach{account->
        val id=account.accountText("id")
        val label=account.accountText("alias").ifBlank{account.accountText("name")}.ifBlank{account.accountText("email")}.ifBlank{"账号"}
        val active=account.optBoolean("active")
        val desktopActive=account.optBoolean("desktopActive")
        val acpActive=account.optBoolean("acpActive")
        val windows=remember(account,service){parseAccountQuotaWindows(account,service)}
        val updatedAt=account.accountText("quotaUpdatedAt").ifBlank{account.accountText("updatedAt")}
        val highlight=active||desktopActive||acpActive
        Surface(
            shape=Radius.Section,
            color=if(highlight)MaterialTheme.colors.primary.copy(alpha=.045f) else MaterialTheme.colors.surface
        ){
            Column(Modifier.fillMaxWidth().padding(14.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)){
                    AccountAvatar(label,highlight=highlight)
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                        Text(label,fontWeight=FontWeight.SemiBold,fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                        val sub=listOf("email","plan","workspace","serviceHost","authMethod","usageReason")
                            .map{account.accountText(it)}.filter{it.isNotBlank()&&it!=label}.distinct().joinToString(" · ")
                        if(sub.isNotBlank())Text(sub,fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f),maxLines=2,overflow=TextOverflow.Ellipsis)
                    }
                    FlowRowCompactBadges(service,active,desktopActive,acpActive,account.optBoolean("disabled"))
                }
                if(windows.isNotEmpty())AccountQuotaBars(windows,updatedAt)
                NativeAccountActions{
                    if(service=="agy"){
                        data.accountRows("targets").forEach{target->
                            val targetId=target.accountText("id")
                            val selected=when(targetId){"desktop"->desktopActive;"acp"->acpActive;else->active}
                            val key="$targetId:$id"
                            val rowBusy=switchingKey==key
                            val shortName=when(targetId){"desktop"->"桌面";"acp"->"ACP";else->"CLI"}
                            if(selected){
                                OutlinedButton(onClick={},enabled=false,contentPadding=PaddingValues(horizontal=10.dp,vertical=4.dp),modifier=Modifier.heightIn(min=32.dp)){
                                    Text("$shortName 当前",fontSize=12.sp)
                                }
                            }else{
                                OutlinedButton(
                                    onClick={quickSwitch(JSONObject().put("accountId",id).put("target",targetId),key)},
                                    enabled=enabled&&target.optBoolean("available")&&!account.optBoolean("disabled"),
                                    contentPadding=PaddingValues(horizontal=10.dp,vertical=4.dp),
                                    modifier=Modifier.heightIn(min=32.dp)
                                ){
                                    if(rowBusy){CircularProgressIndicator(Modifier.size(12.dp),strokeWidth=1.5.dp);Spacer(Modifier.width(4.dp))}
                                    Text("设为 $shortName",fontSize=12.sp)
                                }
                            }
                        }
                        TextButton(onClick={action("history",JSONObject().put("accountId",id).put("days",historyDays))},enabled=enabled,contentPadding=PaddingValues(horizontal=8.dp,vertical=2.dp),modifier=Modifier.heightIn(min=32.dp)){
                            Text("近 ${historyDays} 天历史",fontSize=12.sp)
                        }
                    }else{
                        if(!active&&id!="current"){
                            val rowBusy=switchingKey==id
                            OutlinedButton(
                                onClick={quickSwitch(JSONObject().put("id",id),id)},
                                enabled=enabled&&!account.optBoolean("disabled"),
                                contentPadding=PaddingValues(horizontal=12.dp,vertical=4.dp),
                                modifier=Modifier.heightIn(min=32.dp).testTag("switchAccount:$id")
                            ){
                                if(rowBusy){CircularProgressIndicator(Modifier.size(12.dp),strokeWidth=1.5.dp);Spacer(Modifier.width(4.dp))}
                                Text("切换到此账号",fontSize=12.sp)
                            }
                        }
                        if(service=="claude"){
                            TextButton(onClick={action("refresh",JSONObject().put("id",id))},enabled=enabled,contentPadding=PaddingValues(horizontal=8.dp,vertical=2.dp)){Text("刷新额度",fontSize=12.sp)}
                            TextButton(onClick={action("select",JSONObject().put("id",id))},enabled=enabled,contentPadding=PaddingValues(horizontal=8.dp,vertical=2.dp)){Text("查看历史",fontSize=12.sp)}
                        }
                    }
                }
            }
        }
    }

    if(service=="agy"){
        val serverSystemModels=remember(isolation,data){
            val arr=isolation?.optJSONArray("systemModels")?:data.optJSONArray("systemModels")
            if(arr==null)emptyList() else (0 until arr.length()).mapNotNull{arr.optString(it).takeIf{m->m.isNotBlank()}}
        }
        var draftIsoEnabled by remember(service,serverIsoEnabled){mutableStateOf(serverIsoEnabled)}
        var draftSystemModels by remember(service,serverSystemModels){mutableStateOf(serverSystemModels)}
        var customModelInput by remember(service){mutableStateOf("")}
        Surface(shape=Radius.Section,color=MaterialTheme.colors.surface){
            Column(Modifier.fillMaxWidth().padding(14.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
                Row(Modifier.fillMaxWidth().clickable{showIsolation=!showIsolation}.padding(vertical=2.dp),verticalAlignment=Alignment.CenterVertically){
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                        Text("双账号隔离与模型分流",fontWeight=FontWeight.Medium,fontSize=14.sp)
                        val summary=(if(draftIsoEnabled)"已开启隔离" else "未开启隔离")+(if(draftSystemModels.isNotEmpty())" · ${draftSystemModels.size} 个桌面模型" else " · 默认全部走 CLI")
                        Text(summary,fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))
                    }
                    Text(if(showIsolation)"收起" else "展开",fontSize=12.sp,color=MaterialTheme.colors.primary)
                }
                if(showIsolation){
                    Divider(color=MaterialTheme.colors.onSurface.copy(alpha=.08f))
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                        Column(Modifier.weight(1f).padding(end=8.dp)){
                            Text("CLI / 桌面双账号隔离",fontWeight=FontWeight.Medium,fontSize=13.sp)
                            Text(if(draftIsoEnabled)"CLI 使用独立凭据文件，桌面端保留系统凭据" else "关闭时 CLI 与桌面端共用同一登录账号",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.65f))
                        }
                        Switch(checked=draftIsoEnabled,onCheckedChange={draftIsoEnabled=it},enabled=enabled,modifier=Modifier.testTag("agyIsolationSwitch"))
                    }
                    Text("指定走桌面账号的模型（其余全部走 CLI 隔离账号）：",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.65f))
                    if(draftSystemModels.isEmpty()){
                        Text("当前无强制走桌面端的模型",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.55f))
                    }else{
                        NativeAccountActions{
                            draftSystemModels.forEach{m->
                                OutlinedButton(onClick={draftSystemModels=draftSystemModels.filterNot{it==m}},enabled=enabled,contentPadding=PaddingValues(horizontal=10.dp,vertical=4.dp)){
                                    Text("$m ×",fontSize=12.sp)
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp),verticalAlignment=Alignment.CenterVertically){
                        OutlinedTextField(customModelInput,{customModelInput=it},label={Text("添加桌面模型 ID")},enabled=enabled,singleLine=true,modifier=Modifier.weight(1f))
                        TextButton(onClick={
                            val clean=customModelInput.trim().replace(Regex("^antigravity::(?:desktop/|acp/)?"),"").replace(Regex("-(low|medium|high|xhigh|max)$"),"")
                            if(clean.matches(Regex("^[\\w.-]+$"))){
                                if(clean !in draftSystemModels)draftSystemModels=draftSystemModels+clean
                                customModelInput=""
                            }
                        },enabled=enabled&&customModelInput.isNotBlank()){Text("添加")}
                    }
                    NativeAccountActions{
                        if(draftSystemModels.isNotEmpty())TextButton(onClick={draftSystemModels=emptyList()},enabled=enabled){Text("清空桌面模型")}
                        Button(onClick={
                            action("isolation",JSONObject().put("enabled",draftIsoEnabled).put("systemModels",JSONArray(draftSystemModels)))
                        },enabled=enabled,modifier=Modifier.testTag("saveAgyIsolation")){Text("保存隔离设置")}
                    }
                    Divider(color=MaterialTheme.colors.onSurface.copy(alpha=.08f))
                    Text("历史查询范围",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.65f))
                    NativeAccountActions{listOf(1,7,30,90).forEach{days->TextButton(onClick={historyDays=days},enabled=enabled){Text("${days}天",fontWeight=if(historyDays==days)FontWeight.Bold else FontWeight.Normal)}}}
                }
            }
        }
        val liveWindows=result?.accountRows("windows").orEmpty().ifEmpty{data.accountRows("windows")}
        liveWindows.forEach{window->
            Text("${window.accountText("name").ifBlank{window.accountText("window")}} · ${if(window.has("remainingPercent"))"剩余 ${window.optDouble("remainingPercent")}%" else "尚无额度数据"}"+(window.accountText("resetsAt").takeIf{it.isNotBlank()}?.let{" · $it"}?:""),fontSize=12.sp)
        }
    }

    val history=if(service=="agy")result?.accountRows("points").orEmpty().ifEmpty{result?.optJSONObject("history")?.accountRows("points").orEmpty()}.ifEmpty{result?.accountRows("history").orEmpty()}.ifEmpty{data.accountRows("history")} else data.accountRows("history")
    if(history.isNotEmpty()){
        Text("额度历史",fontWeight=FontWeight.Medium)
        history.takeLast(20).reversed().forEach{point->
            Text(point.accountText("at"),fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))
            point.accountRows("windows").forEach{window->Text("${window.accountText("name").ifBlank{window.accountText("window")}} · ${if(window.has("remainingPercent"))"剩余 ${window.optDouble("remainingPercent")}%" else "尚无额度数据"}"+(window.accountText("resetsAt").takeIf{it.isNotBlank()}?.let{" · $it"}?:""),fontSize=12.sp)}
            point.accountText("reason").takeIf{it.isNotBlank()}?.let{Text(it,fontSize=12.sp)}
        }
    }
    data.accountText("switchReason").takeIf{it.isNotBlank()}?.let{Text(it,fontSize=13.sp)}
}

@OptIn(ExperimentalLayoutApi::class)
@Composable private fun FlowRowCompactBadges(service:String,active:Boolean,desktopActive:Boolean,acpActive:Boolean,disabled:Boolean){
    FlowRow(horizontalArrangement=Arrangement.spacedBy(4.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
        if(service=="agy"){
            if(active)AccountBadgePill("CLI 当前",AppColor.StatusOk)
            if(desktopActive)AccountBadgePill("桌面当前",MaterialTheme.colors.primary)
            if(acpActive)AccountBadgePill("ACP 当前",AppColor.StatusWarning)
        }else if(active){
            AccountBadgePill("当前",AppColor.StatusOk)
        }
        if(disabled)AccountBadgePill("已停用",AppColor.StatusError)
    }
}

@Composable private fun NativeModelAccountForm(data:JSONObject,result:JSONObject?,enabled:Boolean,action:(String,JSONObject)->Unit){
    val uriHandler=LocalUriHandler.current
    var provider by remember(data){mutableStateOf(data.accountText("provider"))}
    var baseUrl by remember(data){mutableStateOf(data.accountText("baseUrl"))}
    var model by remember(data){mutableStateOf(data.accountText("model"))}
    var apiMode by remember(data){mutableStateOf(data.accountText("apiMode"))}
    var apiKey by remember(data){mutableStateOf("")}
    var providerOpen by remember{mutableStateOf(false)}
    var protocolOpen by remember{mutableStateOf(false)}
    val deepseek=data.accountText("app")=="deepseek"
    val protocols=if(deepseek)listOf("" to "自动判断","openai-responses" to "OpenAI Responses","openai-completions" to "OpenAI Chat Completions","anthropic-messages" to "Anthropic Messages") else listOf("" to "自动判断","codex_responses" to "OpenAI Responses","chat_completions" to "OpenAI Chat Completions","anthropic_messages" to "Anthropic Messages")
    val choices=data.accountRows("providerChoices").ifEmpty{if(data.accountText("app")=="hermes")listOf("openrouter","openai-api","openai-codex","deepseek","anthropic","custom").map{JSONObject().put("id",it).put("name",it).put("baseUrl",when(it){"openrouter"->"https://openrouter.ai/api/v1";"openai-api"->"https://api.openai.com/v1";"openai-codex"->"https://chatgpt.com/backend-api/codex";"deepseek"->"https://api.deepseek.com/v1";"anthropic"->"https://api.anthropic.com";else->""})}else emptyList()}
    Text(if(data.optBoolean("configured"))"已配置 · 供应商、协议与默认模型" else "尚未配置 · 请选择供应商并填写默认模型",fontWeight=FontWeight.Medium)
    data.accountText("error").takeIf{it.isNotBlank()}?.let{Text(it,color=MaterialTheme.colors.error)}
    Box{
        OutlinedButton(onClick={providerOpen=true},enabled=enabled){Text(choices.firstOrNull{it.accountText("id")==provider}?.accountText("name")?:provider.ifBlank{"选择供应商"})}
        NativeDropdownMenu(providerOpen,{providerOpen=false}){choices.forEach{choice->DropdownMenuItem(onClick={provider=choice.accountText("id");baseUrl=choice.accountText("baseUrl");apiMode=choice.accountText("apiMode");apiKey="";providerOpen=false}){Text(choice.accountText("name").ifBlank{choice.accountText("id")})}}}
    }
    if(deepseek)OutlinedTextField(provider,{provider=it;apiKey=""},label={Text("供应商 ID")},enabled=enabled,modifier=Modifier.fillMaxWidth(),singleLine=true)
    OutlinedTextField(baseUrl,{baseUrl=it},label={Text("服务地址")},enabled=enabled&&provider!="openai-codex",modifier=Modifier.fillMaxWidth(),singleLine=true)
    Box{
        OutlinedButton(onClick={protocolOpen=true},enabled=enabled&&provider!="openai-codex"){Text("接口协议："+(protocols.firstOrNull{it.first==apiMode}?.second?:apiMode))}
        NativeDropdownMenu(protocolOpen,{protocolOpen=false}){protocols.forEach{(id,label)->DropdownMenuItem(onClick={apiMode=id;protocolOpen=false}){Text(label)}}}
    }
    OutlinedTextField(model,{model=it},label={Text("模型 ID")},enabled=enabled,modifier=Modifier.fillMaxWidth(),singleLine=true)
    if(provider!="openai-codex")OutlinedTextField(apiKey,{apiKey=it},label={Text(if(data.optBoolean("hasKey"))"API Key（同供应商、地址留空保留）" else "API Key")},visualTransformation=PasswordVisualTransformation(),enabled=enabled,modifier=Modifier.fillMaxWidth(),singleLine=true)
    if(provider=="openai-codex"){
        Text(if(data.optBoolean("oauthConfigured"))"已保存 OpenAI 授权" else "需要 OpenAI 授权",fontSize=13.sp)
        TextButton(onClick={action("oauth-start",JSONObject())},enabled=enabled){Text("登录 OpenAI")}
        if(result?.accountText("state")=="waiting"){
            val code=result.accountText("userCode")
            if(code.isNotBlank())Text("授权码：$code",fontWeight=FontWeight.Medium)
            if(result.accountText("verificationUrl")=="https://auth.openai.com/codex/device")TextButton(onClick={uriHandler.openUri("https://auth.openai.com/codex/device")}){Text("打开 OpenAI 授权页面")}
            NativeAccountActions{TextButton(onClick={action("oauth-status",JSONObject())},enabled=enabled){Text("刷新授权状态")};TextButton(onClick={action("oauth-cancel",JSONObject())},enabled=enabled){Text("取消授权")}}
        }
        result?.accountText("message")?.takeIf{it.isNotBlank()}?.let{Text(it,fontSize=13.sp)}
    }
    val payload={JSONObject().put("provider",provider).put("baseUrl",baseUrl).put("model",model).put("apiKey",apiKey).also{if(apiMode.isNotBlank())it.put("apiMode",apiMode)}}
    NativeAccountActions{
        TextButton(onClick={action("models",payload())},enabled=enabled&&baseUrl.isNotBlank()){Text("获取模型")}
        TextButton(onClick={action("test",payload())},enabled=enabled&&baseUrl.isNotBlank()&&model.isNotBlank()){Text("测试连接")}
    }
    val models=result?.optJSONArray("models")?:data.optJSONArray("modelChoices")?:JSONArray()
    if(models.length()>0)NativeAccountActions{for(i in 0 until models.length()){val m=models.optString(i);if(m.isNotBlank())TextButton(onClick={model=m},enabled=enabled){Text(m)}}}
    Button(onClick={action("save",payload())},enabled=enabled){Text("保存")}
}
