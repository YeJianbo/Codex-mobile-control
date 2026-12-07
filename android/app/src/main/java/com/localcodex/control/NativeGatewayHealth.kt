package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.time.Duration
import java.time.Instant
import java.util.Locale

private data class GatewayHealthSnapshot(
    val state:JSONObject,val agents:List<JSONObject>,val desktop:JSONObject?,
)

@Composable internal fun NativeGatewayHealth(vm:NativeViewModel,connected:Boolean,modifier:Modifier=Modifier){
    var snapshot by remember(vm){mutableStateOf<GatewayHealthSnapshot?>(null)}
    var error by remember{mutableStateOf("")}
    var loading by remember{mutableStateOf(false)}
    var revision by remember{mutableIntStateOf(0)}
    LaunchedEffect(vm,connected,revision){
        if(!connected){loading=false;return@LaunchedEffect}
        while(true){
            loading=true
            try{
                val health=vm.managementRequest("/api/mobile-management/health")
                snapshot=GatewayHealthSnapshot(health.optJSONObject("state")?:JSONObject(),healthRows(health,"agents"),health.optJSONObject("desktop"))
                error=""
            }catch(cancel:CancellationException){throw cancel}catch(failure:Exception){error=failure.message?.take(240).orEmpty().ifBlank{"健康状态读取失败"}}
            loading=false
            delay(20000)
        }
    }
    Column(modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(10.dp)){
        val data=snapshot
        if(data==null){
            DashboardCard{
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    Text("网关健康",Modifier.weight(1f),fontSize=14.sp,fontWeight=FontWeight.SemiBold)
                    if(loading)NativeRunningTitle("正在读取…",rememberNativeRunningPulse(true),fontSize=11.sp)
                }
                Text(if(error.isNotBlank())error else "读取电脑网关、服务进程和请求负载",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f))
                TextButton(onClick={revision++},enabled=connected&&!loading){Text("重新读取")}
            }
            return@Column
        }
        val state=data.state;val metrics=state.optJSONObject("metrics")?:JSONObject();val gateway=state.optJSONObject("gateway")?:JSONObject()
        val memory=state.healthNumber("memoryMB")
        val requests=metrics.healthNumber("requests");val errors=metrics.healthNumber("errors");val active=metrics.healthNumber("activeRequests")
        val all=data.agents+listOfNotNull(data.desktop)
        val activeServices=all.count{it.healthProcessRunning()}
        val serviceMemory=all.sumOf{it.optJSONObject("process")?.healthNumber("memoryBytes")?:0.0}
        DashboardCard{
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Text("网关进程",Modifier.weight(1f),fontSize=14.sp,fontWeight=FontWeight.SemiBold)
                HealthPill(if(gateway.optBoolean("running"))"运行中" else "未运行",gateway.optBoolean("running"))
            }
            Text("v${state.healthText("version").ifBlank{"—"}} · 启动 ${gatewayUptime(metrics.healthText("startedAt").ifBlank{state.healthText("startedAt")})}",fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f),maxLines=1,overflow=TextOverflow.Ellipsis)
            Divider(color=MaterialTheme.colors.onSurface.copy(alpha=.07f))
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
                StatisticsCompactStat("内存占用",memory?.let{healthMemory(it*1024*1024)}?:"—",Modifier.weight(1f))
                StatisticsCompactStat("累计请求",requests?.let{healthCount(it)}?:"—",Modifier.weight(1f))
                StatisticsCompactStat("当前并发",active?.let{healthCount(it)}?:"—",Modifier.weight(1f))
            }
            Text("请求失败 ${errors?.let{healthCount(it)}?:"—"} · 负载 ${gatewayLoad(active)} · 服务运行 $activeServices/${all.size}",fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f))
            if(error.isNotBlank())Text(error,fontSize=11.sp,color=MaterialTheme.colors.error)
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Text("每 20 秒更新",Modifier.weight(1f),fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.5f))
                TextButton(onClick={revision++},enabled=connected&&!loading){Text(if(loading)"更新中…" else "刷新")}
            }
        }
        DashboardCard{
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Text("服务占用",Modifier.weight(1f),fontSize=14.sp,fontWeight=FontWeight.SemiBold)
                Text("${healthMemory(serviceMemory)} · $activeServices 个运行",fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.62f))
            }
            val sorted=all.sortedWith(compareByDescending<JSONObject>{it.healthProcessRunning()}.thenByDescending{it.optJSONObject("process")?.healthNumber("memoryBytes")?:0.0})
            sorted.forEachIndexed{index,row->
                if(index>0)Divider(color=MaterialTheme.colors.onSurface.copy(alpha=.07f))
                val process=row.optJSONObject("process")?:JSONObject();val serviceRunning=row.healthProcessRunning()
                val memoryBytes=process.healthNumber("memoryBytes")?:(row.healthNumber("memoryBytes")?:0.0)
                val processes=process.healthNumber("count")?:0.0
                val tasks=row.healthNumber("activeCount")?:0.0
                val models=row.healthNumber("modelCount")?:0.0
                val pending=row.healthNumber("pendingRequests")?:0.0
                Column(verticalArrangement=Arrangement.spacedBy(4.dp)){
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                            Text(row.healthText("name").ifBlank{row.healthText("agent")},fontSize=13.sp,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
                            Text(healthServiceState(row),fontSize=10.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.55f),maxLines=1,overflow=TextOverflow.Ellipsis)
                        }
                        Text(if(serviceRunning||memoryBytes>0)healthMemory(memoryBytes) else "未运行",fontSize=14.sp,fontWeight=FontWeight.Medium,color=if(serviceRunning)MaterialTheme.colors.onSurface else MaterialTheme.colors.onSurface.copy(alpha=.45f))
                    }
                    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
                        StatisticsCompactStat("进程",healthCount(processes),Modifier.weight(1f))
                        StatisticsCompactStat("任务",healthCount(tasks),Modifier.weight(1f))
                        StatisticsCompactStat("模型",healthCount(models),Modifier.weight(1f))
                        if(pending>0)StatisticsCompactStat("等待",healthCount(pending),Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

private fun healthRows(parent:JSONObject,key:String):List<JSONObject>{
    val array=parent.optJSONArray(key)?:return emptyList()
    return (0 until array.length()).mapNotNull{array.optJSONObject(it)}
}
private fun JSONObject.healthText(key:String)=if(isNull(key))"" else optString(key)
private fun JSONObject.healthNumber(key:String):Double?=if(isNull(key))null else optDouble(key,Double.NaN).takeIf{it.isFinite()&&it>=0}
private fun JSONObject.healthProcessRunning():Boolean{
    val process=optJSONObject("process")
    return process?.optString("state")=="running"||(process?.healthNumber("count")?:0.0)>0
}
private fun healthCount(value:Double?):String=value?.let{nativeTokenCount(value.toLong())}?:"—"
private fun healthMemory(value:Double?):String=value?.let{
    when{
        it>=1024*1024*1024->String.format(Locale.ROOT,"%.2f GB",it/(1024*1024*1024))
        it>=1024*1024->String.format(Locale.ROOT,"%.0f MB",it/(1024*1024))
        it>=1024->String.format(Locale.ROOT,"%.1f KB",it/1024)
        else->"${it.toLong()} B"
    }
}?:"—"
private fun gatewayUptime(startedAt:String):String=runCatching{
    val seconds=Duration.between(Instant.parse(startedAt),Instant.now()).seconds.coerceAtLeast(0)
    when{seconds>=86400->"${seconds/86400}天 ${seconds%86400/3600}小时";seconds>=3600->"${seconds/3600}小时 ${seconds%3600/60}分";else->"${seconds/60}分"}
}.getOrDefault("时间未记录")
private fun gatewayLoad(active:Double?):String{
    val value=active?:0.0
    return when{value>=5->"高";value>=2->"中";value>0->"低";else->"空闲"}
}
private fun healthServiceState(row:JSONObject):String{
    val installed=row.opt("installed") as? Boolean
    return when{
        row.healthProcessRunning()->"运行中"
        installed==false->"未安装"
        !row.healthProcessRunning()&&row.optString("state") in listOf("unavailable","stopped")->"已安装 · 未运行"
        row.optString("state")=="ready"->"可用"
        row.optString("state")=="connecting"->"连接中"
        else->"状态未确认"
    }+(row.healthText("version").takeIf{it.isNotBlank()}?.let{" · "+it}?:"")
}

@Composable private fun HealthPill(label:String,ok:Boolean){
    val color=if(ok)MaterialTheme.colors.primary else MaterialTheme.colors.onSurface.copy(alpha=.55f)
    Text(label,Modifier.clip(Radius.Chip).background(color.copy(alpha=.1f)).padding(horizontal=8.dp,vertical=3.dp),fontSize=10.sp,fontWeight=FontWeight.Medium,color=color)
}
