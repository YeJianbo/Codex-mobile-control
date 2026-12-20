package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.background
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder

@Composable internal fun NativeAgentInstructions(vm:NativeViewModel,initialAgent:String,threadId:String,onBack:()->Unit){
    val scope=rememberCoroutineScope()
    var agent by remember(threadId){mutableStateOf(initialAgent)}
    var menu by remember{mutableStateOf(false)}
    val editor=remember(threadId,agent){TextFieldState()}
    val content=editor.text.toString()
    val scroll=rememberScrollState()
    val density=LocalDensity.current
    val keyboard=WindowInsets.ime.getBottom(density)>0
    var focused by remember{mutableStateOf(false)}
    var layout by remember{mutableStateOf<(() -> TextLayoutResult?)?>(null)}
    val cursor=editor.selection.end
    val line=remember(content,cursor){
        var number=1
        for(i in 0 until cursor)if(content[i]=='\n')number++
        number
    }
    // BasicTextField owns scrolling; the measured field shrinks even when
    // its ScrollState.viewportSize stays zero during keyboard transitions.
    var fieldHeight by remember{mutableIntStateOf(0)}
    LaunchedEffect(focused,cursor,content,fieldHeight,keyboard){
        if(!focused || fieldHeight==0 || !editor.selection.collapsed)return@LaunchedEffect
        withFrameNanos{}
        val result=layout?.invoke()?:return@LaunchedEffect
        if(result.layoutInput.text.text!=content)return@LaunchedEffect
        val caret=result.getCursorRect(cursor)
        val margin=minOf(caret.height,fieldHeight/5f)
        val top=scroll.value
        val bottom=top+fieldHeight
        if(caret.bottom+margin>bottom)scroll.scrollTo((caret.bottom+margin-fieldHeight).toInt())
        else if(caret.top-margin<top)scroll.scrollTo((caret.top-margin).toInt().coerceAtLeast(0))
    }
    var saved by remember(threadId,agent){mutableStateOf("")}
    var revision by remember(threadId,agent){mutableStateOf("")}
    var path by remember(threadId,agent){mutableStateOf("")}
    var loading by remember(threadId,agent){mutableStateOf(true)}
    var error by remember{mutableStateOf("")}
    var notice by remember{mutableStateOf("")}
    var confirm by remember{mutableStateOf(false)}
    var nextAgent by remember{mutableStateOf("")}
    val dirty=content!=saved
    fun route():String{
        val kind=if(threadId.isBlank())"global" else "project"
        return "/api/agent-instructions?scope=$kind&agent=$agent"+if(threadId.isBlank())"" else "&threadId="+URLEncoder.encode(threadId,"UTF-8")
    }
    suspend fun load(){
        loading=true;error="";notice="";revision=""
        try{
            val result=vm.threadToolRequest("GET",route())
            saved=result.getString("content")
            editor.edit{replace(0,length,saved);selection=TextRange.Zero}
            scroll.scrollTo(0)
            revision=result.getString("revision");path=result.getString("file")
        }catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:"读取失败"}
        finally{loading=false}
    }
    fun leaveOrSelect(value:String){
        if(dirty){nextAgent=value;confirm=true}else if(value.isEmpty())onBack() else agent=value
    }
    LaunchedEffect(agent,threadId){load()}
    NativeManagementPage(if(threadId.isBlank())"全局指令" else "工作区指令","",{leaveOrSelect("")},stackedHeader=true,modifier=Modifier.testTag("agentInstructionsPage"),actions={
        TextButton(onClick={scope.launch{
            loading=true;error="";notice=""
            try{
                val result=vm.threadToolRequest("PUT",route(),JSONObject().put("content",content).put("revision",revision))
                saved=content;revision=result.getString("revision");notice="已保存"
            }catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:"保存失败"}
            finally{loading=false}
        }},enabled=!loading&&revision.isNotBlank()&&dirty){Text("保存")}
    }){
        Column(Modifier.weight(1f).fillMaxWidth().padding(horizontal=16.dp).padding(bottom=12.dp)){
            val normalized=path.replace('\\','/')
            val file=normalized.substringAfterLast('/')
            Row(Modifier.fillMaxWidth().heightIn(min=44.dp),verticalAlignment=Alignment.CenterVertically){
                Box(Modifier.weight(1f)){
                    Row(Modifier.then(if(threadId.isBlank())Modifier.nativeSettingsRowClick(!loading){menu=true} else Modifier)
                        .heightIn(min=44.dp),verticalAlignment=Alignment.CenterVertically){
                        Text(nativeAgentName(agent),fontSize=14.sp,fontWeight=FontWeight.Medium)
                        if(threadId.isBlank())Icon(painterResource(R.drawable.ic_lucide_chevron_down),"切换助手",Modifier.padding(start=4.dp).size(16.dp),tint=NativeMuted)
                        if(file.isNotBlank())Text(file,Modifier.padding(start=12.dp),color=NativeMuted,fontSize=13.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    DropdownMenu(expanded=menu,onDismissRequest={menu=false}){
                        nativeHarnesses.forEach{item->DropdownMenuItem(onClick={menu=false;if(item!=agent)leaveOrSelect(item)}){Text(nativeAgentName(item))}}
                    }
                }
                Text(listOfNotNull(if(dirty)"未保存" else notice.takeIf{it.isNotBlank()},"第 ${line} 行").joinToString(" · "),fontSize=12.sp,color=NativeMuted)
            }
            if(!keyboard && normalized.isNotBlank())Text(normalized.substringBeforeLast('/',""),Modifier.padding(bottom=8.dp),fontSize=12.sp,color=NativeMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(loading)LinearProgressIndicator(Modifier.fillMaxWidth())
            if(error.isNotBlank())Row(verticalAlignment=Alignment.CenterVertically){
                Text(error,Modifier.weight(1f),color=MaterialTheme.colors.error,fontSize=12.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                TextButton(onClick={if(dirty){nextAgent="reload";confirm=true}else scope.launch{load()}}){Text("重新载入")}
            }
            Box(Modifier.fillMaxWidth().weight(1f).clip(Radius.Field).background(NativeWash).padding(horizontal=12.dp,vertical=10.dp)){
                if(content.isEmpty() && !loading && error.isBlank())Text("输入 Markdown 指令",color=NativeMuted,fontSize=15.sp)
                BasicTextField(state=editor,scrollState=scroll,onTextLayout={layout=it},
                    modifier=Modifier.fillMaxSize().onSizeChanged{fieldHeight=it.height}.onFocusChanged{focused=it.isFocused}.testTag("agentInstructionsEditor"),
                    enabled=!loading&&revision.isNotBlank(),
                    textStyle=LocalTextStyle.current.copy(color=NativeInk,fontSize=15.sp,lineHeight=23.sp),
                    cursorBrush=SolidColor(MaterialTheme.colors.primary))
            }
        }
    }
    if(confirm)NativeAlertDialog(onDismissRequest={confirm=false},title={Text("放弃未保存的修改？")},
        confirmButton={TextButton(onClick={confirm=false;if(nextAgent.isEmpty())onBack() else if(nextAgent=="reload")scope.launch{load()} else agent=nextAgent}){Text("放弃")}},
        dismissButton={TextButton(onClick={confirm=false}){Text("继续编辑")}})
}
