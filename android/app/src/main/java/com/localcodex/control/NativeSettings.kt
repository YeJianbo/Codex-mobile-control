@file:OptIn(androidx.compose.animation.ExperimentalAnimationApi::class,androidx.compose.ui.ExperimentalComposeUiApi::class)
package com.localcodex.control
import com.localcodex.control.NativeThemeSurface as Surface

import androidx.compose.animation.*
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable internal fun NativeSettingsNavigation(destination:String,content:@Composable (String)->Unit){
    val saved=rememberSaveableStateHolder()
    val easing=CubicBezierEasing(.22f,1f,.36f,1f)
    Box(Modifier.fillMaxSize().clipToBounds().testTag("settingsNavigationContainer")){
    AnimatedContent(destination,modifier=Modifier.fillMaxSize(),contentAlignment=Alignment.TopStart,transitionSpec={
        val back=targetState.isEmpty()||targetState=="home"&&initialState.isNotEmpty()||
            targetState=="appearance"&&initialState=="harness-visibility"||
            targetState=="all-quotas"&&initialState in listOf("quota-usage","quota-warmup")||
            targetState=="sessions"&&initialState=="archives"
        val enter=slideInHorizontally(tween(240,easing=easing)){if(back)-it/4 else it}
        val exit=slideOutHorizontally(tween(240,easing=easing)){if(back)it else -it/4}
        (enter togetherWith exit).apply{targetContentZIndex=if(back)-1f else 1f}.using(null)
    },label="settingsNavigation"){page->
        Box(Modifier.fillMaxSize().testTag("settingsFrame:$page")){
        if(page.isNotEmpty())saved.SaveableStateProvider(page){
            val active=page==destination
            CompositionLocalProvider(LocalManagementPageActive provides active){
                Box(Modifier.fillMaxSize().focusProperties{canFocus=active}.then(if(!active)Modifier.clearAndSetSemantics{}else Modifier)){content(page)}
            }
        }
        }
    }
    }
}

@Composable internal fun NativeSettingsHome(connected:Boolean,capabilities:List<String>,onBack:()->Unit,onNavigate:(String)->Unit,updateVersion:String=""){
    NativeManagementPage("设置","",onBack,modifier=Modifier.testTag("settingsHome")){
        NativeSettingsBody{
            NativeSettingsSection("助手与会话"){
                NativeSettingsGroup{
                    SettingsRow("全局指令","AGENTS.md",R.drawable.ic_lucide_file_text,"agent-instructions",onNavigate)
                    SettingsRow("账号与模型","",R.drawable.ic_lucide_circle_user_round,"accounts",onNavigate,true)
                    SettingsRow("会话管理","",R.drawable.ic_lucide_messages_square,"sessions",onNavigate,true)
                    SettingsRow("子代理会话保留天数","",R.drawable.ic_lucide_clock_3,"subagent-retention",onNavigate,true)
                    SettingsRow("MCP 与技能","",R.drawable.ic_lucide_puzzle,"extensions",onNavigate,true)
                    SettingsRow("QQ 与微信","",R.drawable.ic_lucide_share_2,"channels",onNavigate,true)
                    SettingsRow("Huddle","",R.drawable.ic_lucide_messages_square,"huddle",onNavigate,true)
                }
            }
            NativeSettingsSection("额度与用量"){
                NativeSettingsGroup{
                    SettingsRow("账号额度","",R.drawable.ic_lucide_gauge,"all-quotas",onNavigate)
                    SettingsRow("用量统计","",R.drawable.ic_lucide_chart_spline,"statistics",onNavigate,true)
                }
            }
            NativeSettingsSection("应用"){
                NativeSettingsGroup{
                    SettingsRow("外观与侧栏","",R.drawable.ic_lucide_palette,"appearance",onNavigate)
                    SettingsRow("存储与缓存","",R.drawable.ic_lucide_hard_drive,"storage",onNavigate,true)
                    SettingsRow("应用更新",if(updateVersion.isNotBlank())"新版本 $updateVersion" else BuildConfig.VERSION_NAME,R.drawable.ic_lucide_arrow_down_to_line,"app-update",onNavigate,true)
                }
            }
            NativeSettingsSection("电脑"){
                NativeSettingsGroup{
                    if(!connected||"agent-health" in capabilities)SettingsRow("助手状态与更新","",R.drawable.ic_lucide_activity,"agents",onNavigate)
                    SettingsRow("诊断与维护","",R.drawable.ic_lucide_terminal,"diagnostics",onNavigate,!connected||"agent-health" in capabilities)
                    if("local-console-management" in capabilities)SettingsRow("模型与服务","",R.drawable.ic_lucide_monitor,"console",onNavigate,true)
                }
            }
        }
    }
}

@Composable internal fun NativeArchivedThreads(threads:List<ThreadRecord>,loading:Boolean,error:String,connected:Boolean,
    refresh:()->Unit,restore:(ThreadRecord)->Unit,archive:(ThreadRecord)->Unit,busyIds:Set<String>,message:String,back:()->Unit){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.6f)
    NativeManagementPage("已归档与关闭","",back,modifier=Modifier.testTag("archivedThreadsPage"),actions={
        ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新",refresh,enabled=connected&&!loading)
    }){
        LazyColumn(Modifier.weight(1f).fillMaxWidth(),state=rememberNativeManagementListState(),contentPadding=nativeManagementPadding(PaddingValues(16.dp)),verticalArrangement=Arrangement.spacedBy(10.dp)){
            if(!connected)item{Text("连接电脑后查看已归档与关闭的会话",fontSize=14.sp,color=muted)}
            if(error.isNotBlank())item{Text(error,color=MaterialTheme.colors.error,fontSize=13.sp)}
            if(message.isNotBlank())item{Text(message,fontSize=13.sp,color=muted)}
            items(threads,key={it.id}){thread->
                Surface(shape=Radius.Section,color=MaterialTheme.colors.surface){
                    Row(Modifier.fillMaxWidth().padding(start=16.dp,end=8.dp,top=10.dp,bottom=10.dp),verticalAlignment=Alignment.CenterVertically){
                        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(5.dp)){
                            Text(subagentLabel(thread).ifBlank{"会话"},maxLines=2,overflow=TextOverflow.Ellipsis,fontSize=14.sp)
                            Text(if(thread.closureKind=="gatewayClosed")"已关闭" else "已归档",fontSize=11.sp,color=muted)
                            if(thread.projectPath.isNotBlank())Text(nativeDisplayPath(thread.projectPath),maxLines=1,overflow=TextOverflow.Ellipsis,fontSize=11.sp,color=muted)
                        }
                        if(thread.closureKind=="gatewayClosed"&&thread.subagent==null&&nativeThreadAgent(thread)=="codex"&&!thread.readOnly&&!nativeReadOnlyThreadId(thread.id))TextButton(onClick={archive(thread)},enabled=connected&&thread.id !in busyIds,modifier=Modifier.testTag("archiveClosed:${thread.id}")){Text("归档")}
                        TextButton(onClick={restore(thread)},enabled=connected&&thread.id !in busyIds,modifier=Modifier.testTag("restoreArchived:${thread.id}")){Text(if(thread.closureKind=="gatewayClosed")"重新显示" else "恢复")}
                    }
                }
            }
            if(connected&&!loading&&error.isBlank()&&threads.isEmpty())item{Text("没有已归档或关闭的会话",fontSize=14.sp,color=muted)}
        }
    }
}

/** A single inset group carries its rows, without giving every row another glass rim. */
@Composable internal fun NativeSettingsGroup(modifier:Modifier=Modifier,color:Color=MaterialTheme.colors.surface,content:@Composable ColumnScope.()->Unit){
    NativeLiquidSurface(modifier.fillMaxWidth(),shape=Radius.Section,color=color,kind=NativeGlassKind.INSET,
        border=BorderStroke(.5.dp,MaterialTheme.colors.onSurface.copy(alpha=if(MaterialTheme.colors.isLight).055f else .09f))){
        Column(content=content)
    }
}

@Composable internal fun SettingsSectionLabel(text: String) {
    Text(text, Modifier.padding(start = 4.dp).semantics { heading() }, fontSize = 13.sp,
        lineHeight = 18.sp, fontWeight = FontWeight.SemiBold, color = NativeMuted)
}

@Composable internal fun ColumnScope.NativeSettingsBody(content: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier.weight(1f).fillMaxWidth().nativeManagementScroll(rememberScrollState())
            .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
        content = content,
    )
}

@Composable internal fun NativeSettingsSection(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionLabel(title)
        content()
    }
}

@Composable internal fun Modifier.nativeSettingsRowClick(enabled:Boolean=true,role:Role=Role.Button,onClick:()->Unit):Modifier{
    val interaction=remember{MutableInteractionSource()}
    val pressed by interaction.collectIsPressedAsState()
    return background(if(pressed)MaterialTheme.colors.onSurface.copy(alpha=.065f) else Color.Transparent)
        .clickable(interactionSource=interaction,indication=null,enabled=enabled,role=role,onClick=onClick)
}

@Composable private fun SettingsRow(title:String,description:String,icon:Int,route:String,onNavigate:(String)->Unit,divider:Boolean=false){
    if(divider)Divider(Modifier.padding(start=64.dp,end=16.dp),color=MaterialTheme.colors.onSurface.copy(alpha=.065f),thickness=.5.dp)
    NativeNavigationRow(title,"",icon,{onNavigate(route)},Modifier.testTag("settings:$route")){
        if(description.isNotBlank())Text(description,Modifier.widthIn(max=140.dp).padding(end=6.dp),color=NativeMuted,fontSize=12.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
        Icon(painterResource(R.drawable.ic_lucide_chevron_right),null,Modifier.size(16.dp),tint=NativeMuted)
    }
}

/** Settings and file lists share typography, touch targets and quiet icon badges. */
@Composable internal fun NativeNavigationRow(
    title:String,description:String,icon:Int,onClick:()->Unit,modifier:Modifier=Modifier,
    enabled:Boolean=true,iconTint:Color=NativeMuted,trailing:@Composable ()->Unit={
        Icon(painterResource(R.drawable.ic_lucide_chevron_right),null,Modifier.size(16.dp),tint=NativeInk.copy(alpha=.30f))
    },
){
    val compact=description.isBlank()
    Row(modifier.fillMaxWidth().nativeSettingsRowClick(enabled=enabled,onClick=onClick).heightIn(min=if(compact)52.dp else 68.dp)
        .padding(horizontal=16.dp,vertical=if(compact)8.dp else 12.dp),verticalAlignment=Alignment.CenterVertically){
        Box(Modifier.size(36.dp).clip(Radius.Control).background(NativeInk.copy(alpha=.045f)),contentAlignment=Alignment.Center){
            Icon(painterResource(icon),null,Modifier.size(20.dp),tint=iconTint.copy(alpha=if(enabled)iconTint.alpha else .35f))
        }
        Column(Modifier.weight(1f).padding(start=12.dp,end=12.dp),verticalArrangement=Arrangement.spacedBy(3.dp)){
            Text(title,fontSize=15.sp,lineHeight=20.sp,fontWeight=FontWeight.Medium,color=NativeInk.copy(alpha=if(enabled)1f else .45f),maxLines=2,overflow=TextOverflow.Ellipsis)
            if(description.isNotBlank())Text(description,fontSize=12.sp,lineHeight=16.sp,color=NativeMuted,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
        trailing()
    }
}
