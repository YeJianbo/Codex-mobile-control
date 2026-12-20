package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

internal const val HUDDLE_SETTINGS_ROUTE="/api/mobile-management/huddle/settings"
internal val HUDDLE_TELL_WAKE_RANGE=1..16
internal val HUDDLE_ASK_REMINDER_RANGE=10..3600
internal val HUDDLE_ASK_TTL_RANGE=1..168
internal val HUDDLE_MERGE_DELAY_RANGE=100..5000

internal data class HuddleSettings(
    val tellWakeThreshold:Int,
    val askReminderSeconds:Int,
    val askTtlHours:Int,
    val mergeDelayMs:Int,
    val autoRead:Boolean,
)

private fun JSONObject.huddleInteger(key:String,range:IntRange):Int?{
    if(!has(key)||isNull(key))return null
    val value=opt(key)
    val number=(value as? Number)?.toDouble()?:return null
    return number.toInt().takeIf{it in range&&it.toDouble()==number}
}

internal fun parseHuddleSettings(payload:JSONObject?):HuddleSettings?{
    if(payload==null||!payload.has("autoRead")||payload.isNull("autoRead"))return null
    val autoRead=(payload.opt("autoRead") as? Boolean)?:return null
    return HuddleSettings(
        tellWakeThreshold=payload.huddleInteger("tellWakeThreshold",HUDDLE_TELL_WAKE_RANGE)?:return null,
        askReminderSeconds=payload.huddleInteger("askReminderSeconds",HUDDLE_ASK_REMINDER_RANGE)?:return null,
        askTtlHours=payload.huddleInteger("askTtlHours",HUDDLE_ASK_TTL_RANGE)?:return null,
        mergeDelayMs=payload.huddleInteger("mergeDelayMs",HUDDLE_MERGE_DELAY_RANGE)?:return null,
        autoRead=autoRead,
    )
}

internal fun parseHuddleNumber(text:String,range:IntRange):Int?=
    text.trim().toIntOrNull()?.takeIf{it in range}

internal fun HuddleSettings.changedFieldsFrom(current:HuddleSettings):JSONObject{
    val changes=JSONObject()
    if(tellWakeThreshold!=current.tellWakeThreshold)changes.put("tellWakeThreshold",tellWakeThreshold)
    if(askReminderSeconds!=current.askReminderSeconds)changes.put("askReminderSeconds",askReminderSeconds)
    if(askTtlHours!=current.askTtlHours)changes.put("askTtlHours",askTtlHours)
    if(mergeDelayMs!=current.mergeDelayMs)changes.put("mergeDelayMs",mergeDelayMs)
    if(autoRead!=current.autoRead)changes.put("autoRead",autoRead)
    return changes
}

private fun huddleSettingsError(error:Exception)=
    if(error is LocalConsoleRequestException&&error.status==404)"电脑网关需要更新后才能设置 Huddle"
    else error.message?.take(300).orEmpty().ifBlank{"Huddle 设置暂时不可用，请重试"}

@Composable internal fun NativeHuddleSettings(vm:NativeViewModel){
    val connected=vm.state.connected
    val address=vm.state.address
    val activeAddress=vm.state.activeAddress
    val active=LocalManagementPageActive.current
    var settings by remember(vm,address,activeAddress){mutableStateOf<HuddleSettings?>(null)}
    var version by remember(vm,address,activeAddress){mutableIntStateOf(0)}
    var busy by remember(vm,address,activeAddress){mutableStateOf(false)}
    var error by remember(vm,address,activeAddress){mutableStateOf("")}
    var message by remember(vm,address,activeAddress){mutableStateOf("")}
    var revision by remember(vm,address,activeAddress){mutableIntStateOf(0)}
    val scope=rememberCoroutineScope()
    LaunchedEffect(vm,address,activeAddress,connected,active){
        if(connected&&active){
            val readRevision=revision
            if(!busy)try{
                val raw=vm.managementRequest(HUDDLE_SETTINGS_ROUTE)
                val value=parseHuddleSettings(raw)
                if(readRevision==revision&&!busy){
                    if(value==null){settings=null;error="Huddle 设置读取失败，请重试"}
                    else{settings=value;version++;error=""}
                }
            }catch(cancelled:CancellationException){throw cancelled}
            catch(reason:Exception){if(readRevision==revision&&!busy){settings=null;error=huddleSettingsError(reason)}}
        }
    }
    fun save(changes:JSONObject){
        if(busy||!connected||settings==null||changes.length()==0)return
        revision++;busy=true;error="";message=""
        scope.launch{
            var saved=false
            try{
                vm.managementRequest(HUDDLE_SETTINGS_ROUTE,changes)
                saved=true
                val raw=vm.managementRequest(HUDDLE_SETTINGS_ROUTE)
                val value=parseHuddleSettings(raw)
                if(value==null)error="已保存，但重新读取失败，请重试"
                else{settings=value;version++;message="已保存"}
            }catch(cancelled:CancellationException){throw cancelled}
            catch(reason:Exception){
                error=if(saved)"已保存，但重新读取失败：${huddleSettingsError(reason)}" else huddleSettingsError(reason)
            }finally{busy=false}
        }
    }
    val current=settings
    if(current==null){
        if(error.isNotBlank())Text(error,color=MaterialTheme.colors.error)
        else if(!connected)Text("连接电脑后修改 Huddle 设置",color=NativeMuted)
        else LinearProgressIndicator(Modifier.fillMaxWidth())
        return
    }
    NativeHuddleSettingsContent(current,version,connected,busy,error,message,::save)
}

@Composable internal fun NativeHuddleSettingsPage(vm:NativeViewModel,back:()->Unit){
    NativeManagementPage("Huddle","",back){
        NativeSettingsBody {
            NativeHuddleSettings(vm)
        }
    }
}

@Composable private fun HuddleNumberField(
    label:String,value:String,onValueChange:(String)->Unit,valid:Boolean,errorText:String,
    helperText:String,enabled:Boolean,testTag:String,
){
    Column(verticalArrangement=Arrangement.spacedBy(4.dp)){
        OutlinedTextField(value,onValueChange,label={Text(label)},singleLine=true,enabled=enabled,
            keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Number),
            modifier=Modifier.fillMaxWidth().testTag(testTag),isError=!valid,shape=Radius.Button)
        Text(if(valid)helperText else errorText,fontSize=12.sp,
            color=if(valid)MaterialTheme.colors.onSurface.copy(alpha=.6f) else MaterialTheme.colors.error)
    }
}

@Composable internal fun NativeHuddleSettingsContent(
    settings:HuddleSettings,version:Int,connected:Boolean,busy:Boolean,error:String,message:String,
    onSave:(JSONObject)->Unit,
){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.6f)
    var tell by remember(settings,version){mutableStateOf(settings.tellWakeThreshold.toString())}
    var reminder by remember(settings,version){mutableStateOf(settings.askReminderSeconds.toString())}
    var ttl by remember(settings,version){mutableStateOf(settings.askTtlHours.toString())}
    var merge by remember(settings,version){mutableStateOf(settings.mergeDelayMs.toString())}
    var autoRead by remember(settings,version){mutableStateOf(settings.autoRead)}
    val tellValue=parseHuddleNumber(tell,HUDDLE_TELL_WAKE_RANGE)
    val reminderValue=parseHuddleNumber(reminder,HUDDLE_ASK_REMINDER_RANGE)
    val ttlValue=parseHuddleNumber(ttl,HUDDLE_ASK_TTL_RANGE)
    val mergeValue=parseHuddleNumber(merge,HUDDLE_MERGE_DELAY_RANGE)
    val desired=if(tellValue!=null&&reminderValue!=null&&ttlValue!=null&&mergeValue!=null)
        HuddleSettings(tellValue,reminderValue,ttlValue,mergeValue,autoRead) else null
    val changes=if(desired!=null)desired.changedFieldsFrom(settings) else JSONObject()
    val editable=connected&&!busy
    val canSave=editable&&desired!=null&&changes.length()>0
    Column(Modifier.fillMaxWidth().testTag("huddleSettings"),verticalArrangement=Arrangement.spacedBy(20.dp)){
        if(!connected)Text("连接电脑后修改 Huddle 设置",fontSize=12.sp,color=muted)
        NativeSettingsSection("提醒与合并"){
            NativeSettingsGroup{
                Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(12.dp)){
                    HuddleNumberField("告知唤醒条数",tell,{tell=it.filter(Char::isDigit).take(6)},tellValue!=null,
                        "请输入 1–16 条","每个会话单独累计，空闲时唤醒",editable,"huddleTellWakeThreshold")
                    HuddleNumberField("询问提醒间隔（秒）",reminder,{reminder=it.filter(Char::isDigit).take(6)},reminderValue!=null,
                        "请输入 10–3600 秒","范围 10–3600 秒 · 默认 90 秒",editable,"huddleAskReminderSeconds")
                    HuddleNumberField("询问有效期（小时）",ttl,{ttl=it.filter(Char::isDigit).take(6)},ttlValue!=null,
                        "请输入 1–168 小时","范围 1–168 小时 · 默认 24 小时",editable,"huddleAskTtlHours")
                    HuddleNumberField("合并延迟（毫秒）",merge,{merge=it.filter(Char::isDigit).take(6)},mergeValue!=null,
                        "请输入 100–5000 毫秒","范围 100–5000 毫秒 · 默认 900 毫秒",editable,"huddleMergeDelayMs")
                }
            }
        }
        NativeSettingsSection("自动确认"){
            NativeSettingsGroup{
                Row(Modifier.fillMaxWidth().padding(horizontal=14.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){
                    Column(Modifier.weight(1f).padding(end=12.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                        Text("自动标记已读",fontSize=14.sp,fontWeight=FontWeight.Medium)
                        Text("告知和回复送达后，新回合产生输出时标为已读。交接请求仍需回复。",
                            fontSize=11.sp,lineHeight=16.sp,color=muted)
                    }
                    DashboardSwitch(autoRead,{autoRead=it},enabled=editable,modifier=Modifier.testTag("huddleAutoRead"))
                }
            }
        }
        Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
            DashboardAction(if(busy)"正在保存…" else "保存",{if(canSave)onSave(changes)},enabled=canSave,primary=true,
                modifier=Modifier.testTag("huddleSettingsSave"))
            if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
            if(error.isNotBlank())Text(error,Modifier.testTag("huddleSettingsError"),fontSize=13.sp,color=MaterialTheme.colors.error)
            else if(message.isNotBlank())Text(message,Modifier.testTag("huddleSettingsMessage"),fontSize=13.sp,color=muted)
        }
    }
}
