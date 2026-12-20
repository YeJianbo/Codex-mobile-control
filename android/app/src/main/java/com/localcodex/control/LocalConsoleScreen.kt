package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import java.text.DateFormat
import java.util.Date

private fun consoleTime(value:String)=runCatching{DateFormat.getDateTimeInstance(DateFormat.SHORT,DateFormat.SHORT).format(Date.from(java.time.Instant.parse(value)))}.getOrDefault("—")

@Composable internal fun LocalConsoleRoute(vm:NativeViewModel,close:()->Unit,quotaContent:(@Composable ()->Unit)?=null){
    val connected=vm.state.connected
    val active=LocalManagementPageActive.current
    val owner=LocalLifecycleOwner.current
    var foreground by remember(owner){mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))}
    DisposableEffect(owner){val observer=LifecycleEventObserver{_,_->foreground=owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)};owner.lifecycle.addObserver(observer);onDispose{owner.lifecycle.removeObserver(observer)}}
    var section by rememberSaveable{mutableStateOf(if(quotaContent!=null)"额度" else "模型")}
    LaunchedEffect(vm,connected,active,foreground,vm.state.address,section){
        if(connected&&active&&foreground&&section!="额度"){
            fun refresh(){if(section=="统计")vm.loadLocalConsole(includeInfo=false) else vm.loadConsoleInfo()}
            refresh()
            while(true){
                delay(if(section=="统计"&&vm.state.localConsole.statistics?.indexing==true||section!="统计"&&vm.state.localConsole.info?.catalog?.running==true)10000L else 30000L)
                if(vm.state.localConsole.busyAction.isBlank())refresh()
            }
        }
    }
    LocalConsoleContent(vm.state.localConsole,connected,close,{if(section=="统计")vm.loadLocalConsole(includeInfo=false) else vm.loadConsoleInfo()},
        {source,range,pricing->vm.loadLocalConsole(source,range,pricing,includeInfo=false)},
        {action,id,enabled->vm.localConsoleAction(action,id,enabled)},quotaContent=quotaContent,selectedSection=section,onSectionChange={section=it})
}

@Composable internal fun LocalConsoleContent(
    state:LocalConsoleUiState,connected:Boolean,onClose:()->Unit,onRefresh:()->Unit,
    onFilter:(String,String,String)->Unit,onAction:(String,String?,Boolean?)->Unit,modifier:Modifier=Modifier,
    quotaContent:(@Composable ()->Unit)?=null,selectedSection:String?=null,onSectionChange:((String)->Unit)?=null
){
    var savedSection by rememberSaveable{mutableStateOf(if(quotaContent!=null)"额度" else "统计")}
    val section=selectedSection?:savedSection
    val sections=rememberSaveableStateHolder()
    NativeManagementPage(if(quotaContent!=null)"用量与额度" else "电脑控制台",if(quotaContent!=null)"" else if(!connected)"尚未连接电脑" else state.info?.let{"v${it.version} · ${it.models.size} 个模型"}?:"本机服务",onClose,
        modifier=modifier.testTag("localConsole"),actions={
            if(section!="额度")IconButton(onClick=onRefresh,enabled=connected&&!(if(section=="统计")state.statisticsLoading else state.infoLoading)&&state.busyAction.isBlank()){
                Icon(painterResource(R.drawable.ic_lucide_rotate_cw),"刷新电脑控制台")
            }
        },pinnedContent={
            DashboardTabs((if(quotaContent!=null)listOf("额度" to "额度") else emptyList())+listOf("统计" to "统计","模型" to "模型","服务" to "服务"),section,{if(onSectionChange!=null)onSectionChange(it) else savedSection=it},Modifier.padding(horizontal=16.dp,vertical=4.dp))
        }){
                sections.SaveableStateProvider(section){Column(Modifier.weight(1f).clipToBounds().nativeManagementScroll(rememberScrollState()).padding(16.dp).testTag("consoleScroll")){
                    if(!connected&&section!="额度")Text("连接电脑后查看统计与管理模型",color=MaterialTheme.colors.onSurface.copy(alpha=0.65f))
                    if(section=="额度")quotaContent?.invoke()
                    else if(section=="统计")ConsoleStatisticsContent(state,connected,onFilter,onAction)
                    else{
                        if(state.infoError.isNotBlank())ConsoleErrorText(state.infoError)
                        if(state.infoLoading&&state.info==null)Text("正在读取控制台…")
                        if(section=="模型")ConsoleModelsContent(state,connected,onAction) else ConsoleServiceContent(state.info)
                    }
                }}
    }
}

@Composable private fun ConsoleChips(options:List<Pair<String,String>>,selected:String,onSelect:(String)->Unit,modifier:Modifier=Modifier,enabled:Boolean=true){
    DashboardTabs(options,selected,onSelect,modifier,enabled)
}
@Composable internal fun ConsoleErrorText(message:String){Text(message,Modifier.padding(bottom=12.dp),color=MaterialTheme.colors.error,fontSize=13.sp)}

@Composable private fun ConsoleMetrics(values:List<Pair<String,String>>){
    Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        values.chunked(2).forEach{row->
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(12.dp)){
                row.forEach{(label,value)->Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                    Text(label,fontSize=11.sp,color=MaterialTheme.colors.onSurface.copy(alpha=0.65f))
                    Text(value,fontSize=18.sp,fontWeight=FontWeight.SemiBold,letterSpacing=(-0.2).sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                }}
                if(row.size==1)Spacer(Modifier.weight(1f))
            }
        }
    }
}

@Composable private fun ConsolePill(text:String,primary:Boolean=false,modifier:Modifier=Modifier){
    val foreground=if(primary)MaterialTheme.colors.primary else MaterialTheme.colors.onSurface.copy(alpha=0.65f)
    Text(text,modifier.clip(Radius.Chip).background(if(primary)MaterialTheme.colors.primary.copy(alpha=0.10f) else MaterialTheme.colors.onSurface.copy(alpha=0.06f)).padding(horizontal=8.dp,vertical=3.dp),
        fontSize=10.sp,lineHeight=13.sp,fontWeight=if(primary)FontWeight.Medium else FontWeight.Normal,color=foreground,maxLines=1)
}

@Composable private fun ConsoleFeedback(message:String,error:Boolean=false,modifier:Modifier=Modifier){
    val tone=if(error)MaterialTheme.colors.error else MaterialTheme.colors.primary
    Row(modifier.fillMaxWidth().clip(Radius.Field).background(tone.copy(alpha=0.08f)).padding(horizontal=10.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
        Icon(painterResource(if(error)R.drawable.ic_lucide_info else R.drawable.ic_lucide_check),null,Modifier.size(14.dp),tint=tone)
        Text(message,Modifier.padding(start=7.dp).weight(1f),fontSize=12.sp,lineHeight=16.sp,color=tone,maxLines=2,overflow=TextOverflow.Ellipsis)
    }
}

private data class ConsoleModelView(
    val model:ConsoleModel,
    val label:NativeModelCompactLabel,
    val title:String,
    val idPreview:String,
    val duplicate:Boolean,
    val multilineId:Boolean
)

private fun consoleModelIdToken(id:String):String{
    val body=id.substringAfter("::",id)
    return body.substringAfterLast('/').ifBlank{body}.ifBlank{id}
}

private fun consoleModelLabel(model:ConsoleModel):NativeModelCompactLabel =
    nativeCompactModelLabel(NativeModel(model.id,model.name,emptyList(),"",harness=nativeAgent(model.id)))

private fun consoleModelViews(models:List<ConsoleModel>):List<ConsoleModelView>{
    val labelled=models.map{it to consoleModelLabel(it)}
    val groups=labelled.groupBy{it.second.text.trim().ifBlank{it.first.id}.lowercase()}
    return labelled.map{(model,label)->
        val title=label.text.trim().ifBlank{model.id}
        val peers=groups[title.lowercase()].orEmpty()
        val token=consoleModelIdToken(model.id)
        val duplicate=peers.size>1
        val collides=duplicate&&peers.count{consoleModelIdToken(it.first.id).equals(token,true)}>1
        ConsoleModelView(model,label,title,if(collides)model.id else token,duplicate,collides)
    }
}

@Composable private fun ConsoleModelRow(
    view:ConsoleModelView,info:ConsoleInfo,state:LocalConsoleUiState,enabled:Boolean,
    expanded:Boolean,onToggleExpanded:()->Unit,onAction:(String,String?,Boolean?)->Unit
){
    val model=view.model
    val muted=MaterialTheme.colors.onSurface.copy(alpha=0.65f)
    val primary=MaterialTheme.colors.primary
    val pending=state.pendingModelId==model.id&&state.busyAction.isNotBlank()
    val feedback=if(state.feedbackModelId==model.id)state.feedbackText else ""
    val pendingLabel=when(state.busyAction){"toggle"->if(model.enabled)"正在隐藏…" else "正在启用…";"default"->"正在设为默认…";else->"处理中…"}
    Column(Modifier.fillMaxWidth().testTag("consoleModel:${model.id}")){
        Row(Modifier.fillMaxWidth().padding(start=14.dp,end=8.dp,top=10.dp,bottom=4.dp),verticalAlignment=Alignment.CenterVertically){
            NativeModelBrandMark(view.label,20.dp,MaterialTheme.colors.onSurface.copy(alpha=0.75f),Modifier.padding(end=8.dp))
            Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(3.dp)){
                Text(view.title,fontSize=14.sp,lineHeight=18.sp,fontWeight=FontWeight.SemiBold,maxLines=2,overflow=TextOverflow.Ellipsis)
                Text("${if(model.official)"官方" else "中转"} · ${if(model.enabled)"已启用" else "已隐藏"} · ${model.context?.let{"上下文 ${nativeContextCount(it)}"}?:"上下文未记录"}",
                    fontSize=11.sp,lineHeight=15.sp,color=muted,maxLines=2,overflow=TextOverflow.Ellipsis)
            }
            DashboardSwitch(checked=model.enabled,onCheckedChange={onAction("toggle",model.id,it)},enabled=enabled&&!pending,modifier=Modifier.testTag("consoleToggle:${model.id}"))
        }
        Row(Modifier.fillMaxWidth().padding(start=14.dp,end=8.dp,bottom=6.dp),verticalAlignment=Alignment.CenterVertically){
            Row(Modifier.weight(1f).clip(Radius.Button).clickable{onToggleExpanded()}.padding(vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
                Text("ID",fontSize=10.sp,fontWeight=FontWeight.SemiBold,color=muted.copy(alpha=0.8f))
                Text(view.idPreview,Modifier.padding(start=5.dp).weight(1f,fill=false),fontSize=11.sp,lineHeight=15.sp,fontFamily=FontFamily.Monospace,
                    color=if(view.duplicate)MaterialTheme.colors.onSurface.copy(alpha=0.8f) else muted,maxLines=if(view.multilineId)2 else 1,overflow=TextOverflow.Ellipsis)
                Icon(painterResource(if(expanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down),if(expanded)"收起原始 ID" else "查看原始 ID",Modifier.padding(start=3.dp).size(13.dp),tint=muted.copy(alpha=0.7f))
            }
            when{
                pending->Row(Modifier.padding(end=4.dp),verticalAlignment=Alignment.CenterVertically){
                    CircularProgressIndicator(Modifier.size(14.dp),strokeWidth=2.dp,color=primary)
                    Text(pendingLabel,Modifier.padding(start=6.dp),fontSize=11.sp,color=primary,maxLines=1)
                }
                model.isDefault->ConsolePill("电脑默认",primary=true,modifier=Modifier.padding(end=4.dp))
                consoleDefaultAllowed(info,model)->DashboardAction("设为默认",{onAction("default",model.id,null)},Modifier.testTag("consoleDefault:${model.id}"),enabled)
            }
        }
        if(feedback.isNotBlank())ConsoleFeedback(feedback,state.feedbackError,Modifier.padding(start=14.dp,end=10.dp,bottom=8.dp).testTag("consoleModelFeedback:${model.id}"))
        if(expanded){
            Column(Modifier.fillMaxWidth().padding(start=14.dp,end=10.dp,bottom=10.dp).clip(Radius.Field).background(MaterialTheme.colors.onSurface.copy(alpha=0.04f)).padding(horizontal=10.dp,vertical=8.dp)){
                SelectionContainer{Column(verticalArrangement=Arrangement.spacedBy(5.dp)){
                    Text("原始 ID",fontSize=10.sp,fontWeight=FontWeight.Medium,color=muted)
                    Text(model.id,fontSize=11.sp,lineHeight=15.sp,fontFamily=FontFamily.Monospace,color=MaterialTheme.colors.onSurface.copy(alpha=0.85f))
                    if(model.name.isNotBlank()&&model.name!=model.id){
                        Text("原始名称",Modifier.padding(top=3.dp),fontSize=10.sp,fontWeight=FontWeight.Medium,color=muted)
                        Text(model.name,fontSize=11.sp,lineHeight=15.sp,color=MaterialTheme.colors.onSurface.copy(alpha=0.82f))
                    }
                }}
            }
        }
    }
}

@Composable private fun ConsoleModelsContent(state:LocalConsoleUiState,connected:Boolean,onAction:(String,String?,Boolean?)->Unit){
    val info=state.info?:return
    val busy=state.busyAction.isNotBlank()
    val enabled=connected&&!busy&&!state.infoLoading
    val muted=MaterialTheme.colors.onSurface.copy(alpha=0.65f)
    var query by rememberSaveable{mutableStateOf("")}
    var filter by rememberSaveable{mutableStateOf("all")}
    var expandedId by rememberSaveable{mutableStateOf("")}
    val views=remember(info.models){consoleModelViews(info.models)}
    val defaultModel=info.models.firstOrNull{it.id==info.model}
    val defaultLabel=defaultModel?.let{consoleModelLabel(it)}
    val defaultTitle=when{
        info.model.isBlank()->"未设置"
        defaultLabel!=null->defaultLabel.text.trim().ifBlank{info.model}
        else->nativeCompactModelName(info.model)
    }
    Column(Modifier.fillMaxWidth()){
        if(info.catalog.error.isNotBlank())ConsoleErrorText(info.catalog.error)
        if(info.modelError.isNotBlank())ConsoleErrorText(info.modelError)
        NativeSettingsGroup{
            Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.Top){
                    Column(Modifier.weight(1f)){
                        Text("电脑默认模型",fontSize=11.sp,color=muted)
                        Row(Modifier.padding(top=3.dp),verticalAlignment=Alignment.CenterVertically){
                            defaultLabel?.let{label->NativeModelBrandMark(label,20.dp,MaterialTheme.colors.onSurface.copy(alpha=0.8f),Modifier.padding(end=7.dp))}
                            Text(defaultTitle,Modifier.weight(1f,fill=false),fontSize=17.sp,lineHeight=21.sp,fontWeight=FontWeight.SemiBold,maxLines=2,overflow=TextOverflow.Ellipsis)
                        }
                        if(info.model.isNotBlank()&&info.model!=defaultTitle)Text(info.model,Modifier.padding(top=2.dp),fontSize=10.sp,fontFamily=FontFamily.Monospace,color=muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    if(info.catalog.running)CircularProgressIndicator(Modifier.padding(start=10.dp).size(16.dp),strokeWidth=2.dp,color=MaterialTheme.colors.primary)
                }
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                    DashboardAction(if(state.busyAction=="refresh"||info.catalog.running)"正在检查…" else "检查官方模型",{onAction("refresh",null,null)},Modifier.weight(1f).testTag("consoleRefreshModels"),enabled&&!info.catalog.running,primary=true)
                    DashboardAction(if(state.busyAction=="rebuild")"重建中…" else "重建目录",{onAction("rebuild",null,null)},Modifier.testTag("consoleRebuildModels"),enabled&&!info.catalog.running)
                }
                Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
                    Text("上次检查 ${consoleTime(info.catalog.lastChecked)}",fontSize=11.sp,color=muted)
                    if(info.catalog.lastUpdated.isNotBlank())Text("上次更新 ${consoleTime(info.catalog.lastUpdated)}",fontSize=11.sp,color=muted)
                    if(info.catalog.automatic)Text("自动检查间隔 ${info.catalog.intervalHours?.toInt()?:6} 小时",fontSize=11.sp,color=muted)
                }
            }
        }
        TextField(value=query,onValueChange={query=it},placeholder={Text("搜索模型",fontSize=14.sp)},singleLine=true,shape=Radius.Control,
            leadingIcon={Icon(painterResource(R.drawable.ic_lucide_search),null,Modifier.size(18.dp),tint=muted)},
            colors=TextFieldDefaults.textFieldColors(backgroundColor=MaterialTheme.colors.onSurface.copy(alpha=0.035f),focusedIndicatorColor=androidx.compose.ui.graphics.Color.Transparent,unfocusedIndicatorColor=androidx.compose.ui.graphics.Color.Transparent),
            modifier=Modifier.fillMaxWidth().padding(top=14.dp,bottom=10.dp).testTag("consoleModelSearch"))
        ConsoleChips(listOf("all" to "全部","official" to "官方","relay" to "中转","enabled" to "已启用","disabled" to "已隐藏"),filter,{filter=it})
        val queryText=query.trim()
        val filtered=views.filter{view->
            val model=view.model
            when(filter){"official"->model.official;"relay"->!model.official;"enabled"->model.enabled;"disabled"->!model.enabled;else->true}
        }
        val matched=if(queryText.isBlank())filtered else filtered.map{view->
            val model=view.model
            view to fuzzyModelScore(queryText,model.id,"${model.name} ${view.title}","${if(model.official)"官方" else "中转"} ${if(model.enabled)"已启用" else "已隐藏"}")
        }.filter{it.second>=0}.sortedWith(compareByDescending<Pair<ConsoleModelView,Int>>{it.second}.thenBy{it.first.title.lowercase()}.thenBy{it.first.model.id}).map{it.first}
        val enabledCount=info.models.count{it.enabled}
        Text(if(queryText.isNotBlank()||filter!="all")"显示 ${matched.size} / ${info.models.size} 个模型 · $enabledCount 个已启用" else "${info.models.size} 个模型 · $enabledCount 个已启用",
            Modifier.padding(top=12.dp,bottom=6.dp),fontSize=12.sp,color=muted)
        val feedbackVisible=state.feedbackModelId.isNotBlank()&&matched.any{it.model.id==state.feedbackModelId}
        if(state.actionMessage.isNotBlank()&&!feedbackVisible)ConsoleFeedback(state.actionMessage,modifier=Modifier.padding(bottom=10.dp).testTag("consoleFeedback"))
        if(matched.isEmpty()){
            Column(Modifier.fillMaxWidth().padding(vertical=18.dp),horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(6.dp)){
                Text(if(info.models.isEmpty())"模型目录为空" else "没有匹配的模型",fontSize=14.sp,color=muted)
                if(info.models.isNotEmpty())TextButton(onClick={query="";filter="all"}){Text("清除搜索与筛选",fontSize=13.sp)}
            }
        }else{
            NativeSettingsGroup(Modifier.testTag("consoleModelList")){
                Column{
                    matched.forEachIndexed{index,view->
                        if(index>0)Divider(Modifier.padding(horizontal=14.dp),color=MaterialTheme.colors.onSurface.copy(alpha=0.06f),thickness=0.5.dp)
                        ConsoleModelRow(view,info,state,enabled,expandedId==view.model.id,{expandedId=if(expandedId==view.model.id)"" else view.model.id},onAction)
                    }
                }
            }
        }
    }
}

@Composable private fun ConsoleServiceContent(info:ConsoleInfo?){
    if(info==null)return
    val muted=MaterialTheme.colors.onSurface.copy(alpha=0.65f)
    val defaultModel=info.models.firstOrNull{it.id==info.model}
    val defaultLabel=defaultModel?.let{consoleModelLabel(it)}
    val defaultTitle=when{
        info.model.isBlank()->"未设置"
        defaultLabel!=null->defaultLabel.text.trim().ifBlank{info.model}
        else->nativeCompactModelName(info.model)
    }
    val modes=mutableListOf<String>()
    if(info.owned)modes.add("内置目录")
    if(info.nativeCatalog)modes.add("官方目录")
    if(info.relayOnly)modes.add("仅中转")
    if(info.catalog.automatic)modes.add("自动检查 ${info.catalog.intervalHours?.toInt()?:6} 小时")
    if(info.catalog.running)modes.add("检查中")
    Column(verticalArrangement=Arrangement.spacedBy(12.dp)){
        NativeSettingsGroup{
            Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                DashboardHeading("本机服务"){ConsolePill("v${info.version}")}
                ConsoleMetrics(listOf("转发请求" to consoleCount(info.service.requests),"失败请求" to consoleCount(info.service.errors),"正在转发" to consoleCount(info.service.activeRequests),"内存" to (info.service.memoryMB?.let{"$it MB"}?:"—")))
                Text("启动于 ${consoleTime(info.service.startedAt)}",fontSize=11.sp,color=muted)
            }
        }
        NativeSettingsGroup{
            Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                DashboardHeading("模型目录")
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                    listOf("已启用" to info.models.count{it.enabled},"已隐藏" to info.models.count{!it.enabled},"官方" to info.models.count{it.official},"中转" to info.models.count{!it.official}).forEach{(label,value)->
                        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(2.dp)){
                            Text(label,fontSize=11.sp,color=muted)
                            Text(value.toString(),fontSize=16.sp,fontWeight=FontWeight.SemiBold,maxLines=1)
                        }
                    }
                }
                Divider(color=MaterialTheme.colors.onSurface.copy(alpha=0.06f),thickness=0.5.dp)
                Column(verticalArrangement=Arrangement.spacedBy(3.dp)){
                    Text("默认模型",fontSize=11.sp,color=muted)
                    Row(verticalAlignment=Alignment.CenterVertically){
                        defaultLabel?.let{label->NativeModelBrandMark(label,18.dp,MaterialTheme.colors.onSurface.copy(alpha=0.8f),Modifier.padding(end=6.dp))}
                        Text(defaultTitle,Modifier.weight(1f,fill=false),fontSize=14.sp,fontWeight=FontWeight.Medium,maxLines=2,overflow=TextOverflow.Ellipsis)
                    }
                    if(info.model.isNotBlank())Text(info.model,Modifier.padding(top=1.dp),fontSize=10.sp,lineHeight=14.sp,fontFamily=FontFamily.Monospace,color=muted)
                }
                Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
                    Text("提供商",fontSize=11.sp,color=muted)
                    Text(info.provider.ifBlank{"未记录"},fontSize=13.sp,lineHeight=18.sp,color=MaterialTheme.colors.onSurface.copy(alpha=0.85f))
                }
                if(modes.isNotEmpty())Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),horizontalArrangement=Arrangement.spacedBy(6.dp)){
                    modes.forEach{ConsolePill(it)}
                }
            }
        }
        Text("更新于 ${consoleTime(info.updatedAt)}",fontSize=11.sp,color=muted)
    }
}
