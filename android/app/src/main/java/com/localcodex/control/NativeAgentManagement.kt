package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.Locale

data class NativeHarnessProcess(val state:String="unknown",val count:Int=0,val memoryBytes:Long?=null,val sampledAt:String="",val error:String="")
data class NativeHarnessUpdate(val state:String="not_checked",val installedVersion:String="",val latestVersion:String="",val checkedAt:String="",val source:String="",val url:String="",val error:String="")
data class NativeAgentHealth(val agent:String,val name:String,val state:String,val installed:Boolean?,val version:String,val reason:String,val activeCount:Int?,val models:Int?,val pending:Int,val versionError:String,val lastFailure:String,val process:NativeHarnessProcess=NativeHarnessProcess(),val update:NativeHarnessUpdate=NativeHarnessUpdate(),val publicAllowed:Boolean=true)
data class NativeAgentHealthState(val agents:List<NativeAgentHealth> = emptyList(),val loading:Boolean=false,val checkedAt:String="",val error:String="",val desktop:NativeAgentHealth?=null,val checkingUpdates:Boolean=false,val accessBusy:String="")

internal fun parseNativeAgentHealth(row:JSONObject):NativeAgentHealth{
    fun text(data:JSONObject,key:String)=if(data.isNull(key))"" else data.optString(key)
    val process=row.optJSONObject("process")?:JSONObject()
    val update=row.optJSONObject("update")?:JSONObject()
    return NativeAgentHealth(text(row,"agent").ifBlank{text(row,"id")},text(row,"name"),text(row,"state"),row.opt("installed") as? Boolean,text(row,"version"),text(row,"reason"),if(!row.isNull("activeCount"))row.optInt("activeCount") else null,if(!row.isNull("modelCount"))row.optInt("modelCount") else null,row.optInt("pendingRequests"),text(row,"versionError"),row.optJSONObject("lastFailure")?.let{text(it,"message")}.orEmpty(),
        NativeHarnessProcess(text(process,"state").ifBlank{"unknown"},process.optInt("count"),if(process.isNull("memoryBytes"))null else process.optLong("memoryBytes").takeIf{it>=0},text(process,"sampledAt"),text(process,"error")),
        NativeHarnessUpdate(text(update,"state").ifBlank{"not_checked"},text(update,"installedVersion"),text(update,"latestVersion"),text(update,"checkedAt"),text(update,"source"),text(update,"url"),text(update,"error")),row.optBoolean("publicAllowed",true))
}

@Composable internal fun NativeAgentManagement(vm:NativeViewModel,back:()->Unit){
    val state=vm.agentHealth
    val connected=vm.state.connected
    val active=LocalManagementPageActive.current
    val owner=LocalLifecycleOwner.current
    var foreground by remember(owner){mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))}
    DisposableEffect(owner){val observer=LifecycleEventObserver{_,_->foreground=owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)};owner.lifecycle.addObserver(observer);onDispose{owner.lifecycle.removeObserver(observer)}}
    LaunchedEffect(vm,connected,active,foreground,vm.state.address){
        if(connected&&active&&foreground){
            vm.loadAgentHealth()
            while(true){delay(30000);vm.loadAgentHealth()}
        }
    }
    NativeAgentManagementContent(state,connected,back,{vm.loadAgentHealth(force=true)},{vm.checkAgentUpdates()},vm.state.backendRestart,"shared-backend-restart" in vm.state.capabilities,{vm.sharedBackendRestart()},"harness-public-access" in vm.state.capabilities,vm::setHarnessPublicAccess)
}

@Composable internal fun NativeAgentManagementContent(state:NativeAgentHealthState,connected:Boolean,back:()->Unit,onRefresh:()->Unit,onCheckUpdates:()->Unit,restart:NativeBackendRestart=NativeBackendRestart(),canRestart:Boolean=false,onRestart:()->Unit={},canManagePublic:Boolean=false,onPublicAccess:(String,Boolean)->Unit={_,_->}){
    NativeManagementPage("助手状态与更新","",back,modifier=Modifier.testTag("agentManagement"),actions={
        ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新",onRefresh,enabled=connected&&!state.loading)
        ChromeButton(R.drawable.ic_lucide_arrow_down_to_line,if(state.checkingUpdates)"正在检查更新" else "检查更新",onCheckUpdates,
            enabled=connected&&!state.checkingUpdates,modifier=Modifier.padding(start=6.dp).testTag("checkHarnessUpdates"))
    }){
        Column(Modifier.weight(1f).nativeManagementScroll(rememberScrollState()).padding(horizontal=16.dp,vertical=12.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
            if(!connected)Text("连接电脑后查看助手状态",Modifier.padding(horizontal=4.dp),fontSize=13.sp,color=NativeMuted)
            if(state.error.isNotBlank())Text(state.error,Modifier.padding(horizontal=4.dp),fontSize=13.sp,color=MaterialTheme.colors.error)
            if(connected&&!state.loading&&state.error.isBlank()&&state.agents.isEmpty()&&state.desktop==null){
                Text("没有可显示的助手",Modifier.padding(horizontal=4.dp,vertical=24.dp),fontSize=13.sp,color=NativeMuted)
            }
            (state.agents+listOfNotNull(state.desktop)).forEach{agent->key(agent.agent){AgentHealthCard(agent,connected,state,restart,canRestart,onRestart,canManagePublic,onPublicAccess)}}
            if(state.checkedAt.isNotBlank())Text("检查于 ${runCatching{java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date.from(java.time.Instant.parse(state.checkedAt)))}.getOrDefault(state.checkedAt)}",
                Modifier.padding(horizontal=4.dp,vertical=2.dp),fontSize=11.sp,color=NativeMuted.copy(alpha=.75f))
        }
    }
}

private fun agentStateLabel(agent:NativeAgentHealth,connected:Boolean)=when{
    !connected->"未连接"
    agent.activeCount!=null&&agent.activeCount>0->"运行中"
    agent.installed==null->"安装状态未知"
    agent.installed==false->"未安装"
    agent.state=="ready"->"可用"
    agent.state=="connecting"->"连接中"
    agent.agent=="codex-desktop"->"已安装"
    else->"需检查"
}

private fun agentMemory(value:Long?):String=value?.let{
    if(it>=1024L*1024*1024)String.format(Locale.ROOT,"%.2f GB",it.toDouble()/(1024*1024*1024))
    else String.format(Locale.ROOT,"%.1f MB",it.toDouble()/(1024*1024))
}?:"—"

private fun agentProcessLabel(agent:NativeAgentHealth,connected:Boolean)=when{
    !connected->"—"
    agent.process.state=="running"->"运行中 · ${agent.process.count}"
    agent.process.state=="stopped"->"未运行"
    else->"—"
}

@Composable private fun AgentHealthCard(agent:NativeAgentHealth,connected:Boolean,state:NativeAgentHealthState,restart:NativeBackendRestart,canRestart:Boolean,onRestart:()->Unit,canManagePublic:Boolean,onPublicAccess:(String,Boolean)->Unit){
    DashboardCard(Modifier.testTag("agentHealth:${agent.agent}")){
        val ready=connected&&agent.state=="ready"
        val running=agent.activeCount?.takeIf{it>0}
        val issues=listOfNotNull(
            agent.reason.takeIf{it.isNotBlank()},
            agent.process.error.takeIf{it.isNotBlank()},
            agent.update.error.takeIf{it.isNotBlank()},
            agent.versionError.takeIf{it.isNotBlank()},
        ).distinct()
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
            Text(agent.name,Modifier.weight(1f),fontSize=16.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
            AgentStatusPill(agentStateLabel(agent,connected),ready||running!=null)
        }
        if(running!=null||(agent.agent=="codex"&&agent.pending>0)){
            val runningLabel=running?.let{"$it 个任务运行中"}.orEmpty()
            val pendingLabel=if(agent.agent=="codex"&&agent.pending>0)"${agent.pending} 个等待请求" else ""
            Text(listOf(runningLabel,pendingLabel).filter{it.isNotBlank()}.joinToString(" · "),
                fontSize=12.sp,fontWeight=FontWeight.Medium,color=MaterialTheme.colors.primary)
        }
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
            AgentMeta("版本",agent.version.ifBlank{"—"},Modifier.weight(1.2f))
            AgentMeta("进程",agentProcessLabel(agent,connected),Modifier.weight(1f))
            AgentMeta("内存",if(connected)agentMemory(agent.process.memoryBytes) else "—",Modifier.weight(.8f))
        }
        val counts=listOfNotNull(agent.models?.takeIf{it>0}?.let{"$it 个模型"})
        if(counts.isNotEmpty())Text(counts.joinToString(" · "),fontSize=11.sp,color=NativeMuted.copy(alpha=.85f))
        val updateLine=when(agent.update.state){
            "checking"->"正在检查新版…"
            "current"->"已是最新版本"
            "available"->"发现新版 "+agent.update.latestVersion.ifBlank{"可用"}
            else->""
        }
        if(updateLine.isNotBlank())Text(updateLine,fontSize=12.sp,color=if(agent.update.state=="available")MaterialTheme.colors.primary else NativeMuted)
        if(issues.isNotEmpty())Column(verticalArrangement=Arrangement.spacedBy(3.dp)){
            issues.forEach{Text(it,fontSize=12.sp,lineHeight=17.sp,color=MaterialTheme.colors.error)}
        }
        if(agent.lastFailure.isNotBlank())Text("上次任务失败 · ${agent.lastFailure}",fontSize=12.sp,lineHeight=17.sp,color=MaterialTheme.colors.error)
        if(canManagePublic&&agent.agent!="codex-desktop")Row(Modifier.fillMaxWidth().padding(top=2.dp),verticalAlignment=Alignment.CenterVertically){
            Text("公网访问",Modifier.weight(1f),fontSize=14.sp)
            DashboardSwitch(agent.publicAllowed,{onPublicAccess(agent.agent,it)},enabled=connected&&state.accessBusy.isBlank(),modifier=Modifier.testTag("harnessPublic:${agent.agent}"))
        }
        if(agent.agent=="codex"&&canRestart){
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
                if(restart.done)Text("共享后端已重启",fontSize=12.sp,color=NativeMuted)
                else if(restart.error.isNotBlank())Text(restart.error,Modifier.weight(1f),fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=2,overflow=TextOverflow.Ellipsis)
                else Spacer(Modifier.weight(1f))
                TextButton(onClick=onRestart,enabled=connected&&!restart.busy,modifier=Modifier.testTag("agentRestart:codex")){Text(if(restart.busy)"正在检查…" else "重启 Codex",fontSize=13.sp)}
            }
        }
    }
}

@Composable private fun AgentStatusPill(label:String,positive:Boolean){
    Surface(shape=Radius.Chip,color=if(positive)MaterialTheme.colors.primary.copy(alpha=.12f) else MaterialTheme.colors.onSurface.copy(alpha=.06f)){
        Text(label,Modifier.padding(horizontal=9.dp,vertical=4.dp),fontSize=11.sp,fontWeight=FontWeight.Medium,maxLines=1,
            color=if(positive)MaterialTheme.colors.primary else NativeMuted)
    }
}

@Composable private fun AgentMeta(label:String,value:String,modifier:Modifier=Modifier){
    Column(modifier,verticalArrangement=Arrangement.spacedBy(3.dp)){
        Text(label,fontSize=11.sp,color=NativeMuted.copy(alpha=.8f),maxLines=1)
        Text(value,fontSize=13.sp,lineHeight=18.sp,fontWeight=FontWeight.Medium,maxLines=2,overflow=TextOverflow.Ellipsis)
    }
}
