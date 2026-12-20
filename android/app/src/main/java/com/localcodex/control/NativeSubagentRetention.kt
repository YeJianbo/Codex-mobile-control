package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

internal const val SUBAGENT_RETENTION_ROUTE="/api/mobile-management/statistics/subagent-retention"
internal const val SUBAGENT_RETENTION_DEFAULT_DAYS=7
internal const val SUBAGENT_RETENTION_MIN_DAYS=1
internal const val SUBAGENT_RETENTION_MAX_DAYS=3650

internal fun subagentRetentionDays(payload:JSONObject?):Int?{
    if(payload==null||!payload.has("days")||payload.isNull("days"))return null
    return payload.optInt("days",0).takeIf{it in SUBAGENT_RETENTION_MIN_DAYS..SUBAGENT_RETENTION_MAX_DAYS}
}

internal fun parseSubagentRetentionDays(text:String):Int?=
    text.trim().toIntOrNull()?.takeIf{it in SUBAGENT_RETENTION_MIN_DAYS..SUBAGENT_RETENTION_MAX_DAYS}

private fun subagentRetentionError(error:Exception)=
    if(error is LocalConsoleRequestException&&error.status==404)"电脑网关需要更新后才能设置子代理会话保留天数"
    else error.message?.take(300).orEmpty().ifBlank{"子代理会话保留天数暂时不可用，请重试"}

/**
 * The gateway cleans up only finished subagent sessions past this many days and
 * folds their usage into the parent session as deleted subagents.
 */
@Composable internal fun NativeSubagentRetention(vm:NativeViewModel){
    val connected=vm.state.connected
    val active=LocalManagementPageActive.current
    var days by remember(vm,connected){mutableStateOf<Int?>(null)}
    var busy by remember{mutableStateOf(false)}
    var error by remember{mutableStateOf("")}
    var message by remember{mutableStateOf("")}
    var revision by remember{mutableIntStateOf(0)}
    val scope=rememberCoroutineScope()
    LaunchedEffect(vm,connected,active){
        if(connected&&active){
            val readRevision=revision
            if(!busy)try{
                val value=vm.managementRequest(SUBAGENT_RETENTION_ROUTE)
                if(readRevision==revision&&!busy){days=requireNotNull(subagentRetentionDays(value)){"保留天数读取失败"};error=""}
            }catch(cancelled:CancellationException){throw cancelled}
            catch(reason:Exception){if(readRevision==revision&&!busy)error=subagentRetentionError(reason)}
        }
    }
    fun save(value:Int){
        if(busy||!connected)return
        revision++;busy=true;error="";message=""
        scope.launch{
            try{
                val result=vm.managementRequest(SUBAGENT_RETENTION_ROUTE,JSONObject().put("days",value))
                days=requireNotNull(subagentRetentionDays(result)){"保留天数保存失败"};message="已保存"
            }catch(cancelled:CancellationException){throw cancelled}
            catch(reason:Exception){error=subagentRetentionError(reason)}
            finally{busy=false}
        }
    }
    NativeSubagentRetentionContent(days,connected,busy,error,message,::save)
}

@Composable internal fun NativeSubagentRetentionPage(vm:NativeViewModel,back:()->Unit){
    NativeManagementPage("子代理会话保留天数","",back){
        NativeSettingsBody {
            NativeSettingsGroup {
                Box(Modifier.padding(14.dp)) { NativeSubagentRetention(vm) }
            }
        }
    }
}

@Composable internal fun NativeSubagentRetentionContent(days:Int?,connected:Boolean,busy:Boolean,error:String,message:String,onSave:(Int)->Unit){
    var draft by remember(days){mutableStateOf((days?:SUBAGENT_RETENTION_DEFAULT_DAYS).toString())}
    val value=parseSubagentRetentionDays(draft)
    val valid=value!=null
    Column(Modifier.fillMaxWidth().testTag("subagentRetention"),verticalArrangement=Arrangement.spacedBy(8.dp)){
        Text("仅清理已结束的子代理会话，用量保留在原父会话的「已删除子代理」中。",fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))
        OutlinedTextField(draft,{draft=it.filter(Char::isDigit).take(4)},label={Text("保留天数（天）")},
            singleLine=true,enabled=connected&&!busy&&days!=null,keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Number),
            modifier=Modifier.fillMaxWidth().testTag("subagentRetentionDays"),isError=!valid,shape=Radius.Button)
        if(!valid)Text("请输入 1–3650 天",fontSize=12.sp,color=MaterialTheme.colors.error)
        else Text("默认 7 天",fontSize=12.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))
        DashboardAction("保存",{value?.let(onSave)},enabled=connected&&days!=null&&!busy&&valid&&value!=days,primary=true,modifier=Modifier.testTag("subagentRetentionSave"))
        if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
        if(error.isNotBlank())Text(error,fontSize=13.sp,color=MaterialTheme.colors.error)
        else if(message.isNotBlank())Text(message,fontSize=13.sp,color=MaterialTheme.colors.onSurface.copy(alpha=.6f))
    }
}
