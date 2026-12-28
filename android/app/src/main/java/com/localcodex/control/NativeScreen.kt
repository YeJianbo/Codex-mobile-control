@file:OptIn(androidx.compose.animation.ExperimentalAnimationApi::class, androidx.compose.foundation.ExperimentalFoundationApi::class, androidx.compose.ui.ExperimentalComposeUiApi::class)
package com.localcodex.control
import com.localcodex.control.NativeThemeSurface as Surface
import com.localcodex.control.NativeInk as Ink
import com.localcodex.control.NativeMuted as Muted
import com.localcodex.control.NativeWash as Wash
import com.localcodex.control.NativeAccent as Accent
import com.localcodex.control.NativeGlassEdge as GlassEdge
import com.localcodex.control.NativeControlEase as ControlEase
import com.localcodex.control.nativeDisclosureEnter as disclosureEnter
import com.localcodex.control.nativeDisclosureExit as disclosureExit
import com.localcodex.control.nativeChevronMotion as chevronMotion
import com.localcodex.control.NativePrimaryButton as Button
import com.localcodex.control.NativeTextEntry as Entry

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.togetherWith
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateColor
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.AbsoluteRoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt
import kotlin.math.min

private val sidebarModuleKeys=listOf("projects","goals","unread","pinned","recent")
@Composable internal fun PopupMenuRow(icon:Int,label:String,danger:Boolean=false,compact:Boolean=false,action:()->Unit){
    val color=if(danger)AppColor.Danger else Ink
    val feedback=rememberHaptics()
    Row(Modifier.fillMaxWidth().heightIn(min=48.dp).clip(Radius.MenuItem).clickable{feedback.keyTap();action()}.padding(horizontal=if(compact)12.dp else 16.dp,vertical=if(compact)8.dp else 12.dp),verticalAlignment=Alignment.CenterVertically){ModernIcon(icon,null,Modifier.size(if(compact)18.dp else 20.dp),color);Text(label,Modifier.padding(start=if(compact)10.dp else 14.dp),fontSize=if(compact)14.sp else 15.sp,color=color)}
}
@Composable internal fun ModernToggle(checked:Boolean,enabled:Boolean=true,change:(Boolean)->Unit){
    val color=Accent
    val transition=updateTransition(checked,label="toggle")
    val track=transition.animateColor(transitionSpec={tween(160,easing=ControlEase)},label="toggleTrack"){if(it)color else Ink.copy(alpha=0.16f)}
    val thumb=transition.animateFloat(transitionSpec={spring(dampingRatio=1f,stiffness=1000f,visibilityThreshold=0.05f)},label="toggleThumb"){if(it)21f else 3f}
    val density=LocalDensity.current
    Box(Modifier.size(48.dp).semantics{stateDescription=if(checked)"开" else "关"}
        .toggleable(value=checked,enabled=enabled,role=Role.Switch,onValueChange=change),contentAlignment=Alignment.Center){
        Box(Modifier.size(46.dp,28.dp).graphicsLayer{alpha=if(enabled)1f else 0.38f}.clip(CircleShape)
            .drawBehind{drawRoundRect(track.value,cornerRadius=CornerRadius(size.height/2))}){
            Box(Modifier.size(22.dp).graphicsLayer{translationX=with(density){thumb.value.dp.toPx()};translationY=with(density){3.dp.toPx()}}.clip(CircleShape).background(Color.White))
        }
    }
}
@Composable internal fun ModernDropdown(expanded:Boolean,dismiss:()->Unit,width:Dp,scrollable:Boolean=true,edgeMargin:Dp=8.dp,placement:NativePopupPlacement=NativePopupPlacement.OVER_ANCHOR,modifier:Modifier=Modifier,content:@Composable ColumnScope.()->Unit){
    var mounted by remember{mutableStateOf(expanded)}
    var layoutReady by remember{mutableStateOf(false)}
    val visibility=remember{Animatable(0f)}
    val backdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
    val parentMotion=LocalNativeGlassMotion.current
    val samplingMotion=remember(parentMotion){{parentMotion();visibility.value}}
    LaunchedEffect(expanded,backdrop){
        if(expanded){
            if(!mounted){layoutReady=false;mounted=true}
            snapshotFlow{layoutReady}.first{it}
            awaitNativeGlassBackdrop(backdrop)
            withFrameNanos{}
        }
        visibility.animateTo(if(expanded)1f else 0f,spring(dampingRatio=1f,stiffness=if(expanded)1000f else 1400f,visibilityThreshold=0.01f))
        if(!expanded){mounted=false;layoutReady=false}
    }
    if(!mounted)return
    BackHandler(expanded){dismiss()}
    val maxHeight=minOf(420.dp,LocalConfiguration.current.screenHeightDp.dp*0.62f)
    val contentWidth=minOf(width,(LocalConfiguration.current.screenWidthDp.dp-edgeMargin*2-12.dp).coerceAtLeast(1.dp))
    val margin=with(LocalDensity.current){edgeMargin.roundToPx()}
    val origin=remember{mutableStateOf(TransformOrigin.Center)}
    val positioner=remember(margin,placement){object:PopupPositionProvider{
        override fun calculatePosition(anchorBounds:IntRect,windowSize:IntSize,layoutDirection:LayoutDirection,popupContentSize:IntSize):IntOffset{
            val position=nativePopupPlacement(anchorBounds,windowSize,popupContentSize,margin,placement)
            origin.value=position.second
            return position.first
        }
    }}
    // 非聚焦弹窗：打开菜单不再抢走输入框焦点（否则键盘先收、菜单关闭后又弹出）。
    // 键盘事件仍由宿主处理，返回键经 BackHandler(expanded) 关闭菜单。
    Popup(onDismissRequest={if(expanded)dismiss()},popupPositionProvider=positioner,properties=PopupProperties(focusable=false,dismissOnClickOutside=true)){
        CompositionLocalProvider(LocalNativeGlassBackdrop provides backdrop,LocalNativeGlassMotion provides samplingMotion){
        NativeGlassSurface(shape=RoundedCornerShape(22.dp),kind=NativeGlassKind.MENU,elevation=0.dp,color=MaterialTheme.colors.surface,modifier=modifier.padding(6.dp).width(contentWidth).graphicsLayer{transformOrigin=origin.value;alpha=visibility.value;scaleX=0.95f+0.05f*visibility.value;scaleY=scaleX}){
            Column(Modifier.testTag("modernDropdown").onSizeChanged{if(it.width>0&&it.height>0)layoutReady=true}.heightIn(max=maxHeight).then(if(scrollable)Modifier.verticalScroll(rememberScrollState()) else Modifier),content=content)
        }
        }
    }
}
@Composable private fun NativeSlashCommandPopup(commands:List<NativeCommand>,select:(String)->Unit){
    if(commands.isEmpty())return
    val backdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
    val density=LocalDensity.current
    val margin=with(density){6.dp.roundToPx()}
    val width=minOf(LocalConfiguration.current.screenWidthDp.dp-24.dp,480.dp)
    val positioner=remember(margin){object:PopupPositionProvider{
        override fun calculatePosition(anchorBounds:IntRect,windowSize:IntSize,layoutDirection:LayoutDirection,popupContentSize:IntSize):IntOffset{
            val x=(anchorBounds.left+(anchorBounds.width-popupContentSize.width)/2).coerceIn(0,(windowSize.width-popupContentSize.width).coerceAtLeast(0))
            return IntOffset(x,(anchorBounds.top-popupContentSize.height-margin).coerceAtLeast(0))
        }
    }}
    Popup(onDismissRequest={},popupPositionProvider=positioner,properties=PopupProperties(focusable=false,dismissOnClickOutside=false,dismissOnBackPress=false)){
        CompositionLocalProvider(LocalNativeGlassBackdrop provides backdrop){
        NativeGlassSurface(shape=RoundedCornerShape(22.dp),kind=NativeGlassKind.MENU,color=MaterialTheme.colors.surface,elevation=0.dp,modifier=Modifier.padding(6.dp).width(width)){
            Column(Modifier.testTag("slashCommands").heightIn(max=220.dp).verticalScroll(rememberScrollState()).padding(4.dp)){
                commands.forEach{command->NativeCommandRow(command){select(command.name)}}
            }
        }
        }
    }
}
private fun nativeCommandIcon(name:String)=when(name){
    "new"->R.drawable.ic_lucide_square_pen
    "help"->R.drawable.ic_lucide_circle_question_mark
    "status"->R.drawable.ic_lucide_gauge
    "usage"->R.drawable.ic_lucide_chart_spline
    "model"->R.drawable.ic_lucide_bot
    "effort"->R.drawable.ic_lucide_brain
    "permissions"->R.drawable.ic_lucide_shield_check
    "goal"->R.drawable.ic_lucide_target
    "plan"->R.drawable.ic_lucide_list_todo
    "pin"->R.drawable.ic_lucide_pin
    "compact"->R.drawable.ic_lucide_minimize_2
    "fast"->R.drawable.ic_lucide_zap
    else->R.drawable.ic_lucide_terminal
}
@Composable private fun NativeCommandRow(command:NativeCommand,onClick:(()->Unit)?=null){
    val row=Modifier.fillMaxWidth().heightIn(min=48.dp).clip(Radius.MenuItem)
    Row(row.then(if(onClick!=null)Modifier.clickable(onClick=onClick) else Modifier).padding(horizontal=10.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(nativeCommandIcon(command.name),null,Modifier.size(16.dp),Muted)
        Text("/${command.name}",Modifier.padding(start=9.dp),fontSize=13.sp,fontFamily=FontFamily.Monospace,fontWeight=FontWeight.Medium,maxLines=1)
        Text(command.description,Modifier.weight(1f).padding(start=10.dp),fontSize=11.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}
@Composable internal fun EffortSlider(efforts:List<String>,current:String,change:(String)->Unit,compact:Boolean=false,showLabel:Boolean=true,model:NativeModel?=null){
    val levels=remember(efforts){nativeOrderedEfforts(efforts)}
    if(levels.size<2)return
    var index by remember(levels){mutableIntStateOf(levels.indexOf(current).coerceAtLeast(0))}
    var position by remember(levels){mutableFloatStateOf(index.toFloat())}
    var dragging by remember{mutableStateOf(false)}
    var pressed by remember{mutableStateOf(false)}
    val onChange by rememberUpdatedState(change)
    val selected by rememberUpdatedState(current)
    LaunchedEffect(current,levels){if(!dragging){index=levels.indexOf(current).coerceAtLeast(0);position=index.toFloat()}}
    val displayed by animateFloatAsState(position,if(dragging)snap() else spring(dampingRatio=0.85f,stiffness=500f),label="effortPosition")
    val thumbScale by animateFloatAsState(if(pressed||dragging)1.12f else 1f,spring(dampingRatio=0.8f,stiffness=600f),label="effortPress")
    var width by remember{mutableFloatStateOf(1f)}
    val haptics=rememberHaptics()
    val ultraLevel=remember(levels,model){nativeUltraEffortLevel(model,levels)}
    val ultra=ultraLevel!=null&&levels[index]==ultraLevel
    val trackColor=nativeEffortColor(levels[index],Accent,ultra)
    val ultraBrush=remember{Brush.horizontalGradient(AppColor.UltraTrack)}
    val surface=MaterialTheme.colors.surface
    val inactive=Wash
    val muted=Muted
    val edge=with(LocalDensity.current){(if(compact)17.dp else 19.dp).toPx()}
    fun move(x:Float){
        position=((x-edge)/(width-2f*edge).coerceAtLeast(1f)*levels.lastIndex).coerceIn(0f,levels.lastIndex.toFloat())
        val next=position.roundToInt()
        if(next!=index)haptics.clockTick()
        index=next
    }
    Column{
    if(showLabel)Text("思考强度 · ${modelEffortName(model,levels[index])}",modifier=Modifier.padding(start=if(compact)12.dp else 4.dp,top=if(compact)2.dp else 22.dp,bottom=if(compact)0.dp else 5.dp),fontSize=if(compact)12.sp else 13.sp,color=nativeEffortColor(levels[index],Muted,ultra))
    Canvas(Modifier.fillMaxWidth().padding(horizontal=if(compact)10.dp else 4.dp,vertical=8.dp).height(if(compact)34.dp else 38.dp).testTag("effortSlider").semantics{
        contentDescription="思考强度"
        stateDescription=modelEffortName(model,levels[index])
        progressBarRangeInfo=ProgressBarRangeInfo(index.toFloat(),0f..levels.lastIndex.toFloat(),levels.size-2)
        setProgress{target->
            val next=target.roundToInt().coerceIn(levels.indices)
            if(next==index)false else{
                index=next
                position=next.toFloat()
                onChange(levels[next])
                true
            }
        }
    }.onSizeChanged{width=it.width.toFloat()}
        .pointerInput(levels){detectTapGestures(onPress={pressed=true;try{tryAwaitRelease()}finally{pressed=false}},onTap={move(it.x);position=index.toFloat();onChange(levels[index])})}
        .pointerInput(levels){detectHorizontalDragGestures(
            onDragStart={dragging=true;move(it.x)},
            onDragEnd={dragging=false;position=index.toFloat();onChange(levels[index])},
            onDragCancel={dragging=false;index=levels.indexOf(selected).coerceAtLeast(0);position=index.toFloat()}
        ){pointer,_->move(pointer.position.x);pointer.consume()}}){
        val radius=size.height/2f
        val start=radius
        val end=size.width-radius
        val thumbX=start+(end-start)*displayed.coerceIn(0f,levels.lastIndex.toFloat())/levels.lastIndex
        drawRoundRect(inactive,cornerRadius=CornerRadius(radius),size=size)
        val filledSize=Size((thumbX+radius).coerceAtMost(size.width),size.height)
        if(ultra){
            drawRoundRect(ultraBrush,cornerRadius=CornerRadius(radius),size=filledSize)
            // Fixed glints keep the Ultra treatment inexpensive and stable while dragging.
            for(i in 0 until 14){
                val x=start+(end-start)*((i*37+11)%97)/100f
                val y=radius+radius*((i*23%61)-30)/50f
                if(x<thumbX-radius){
                    val glint=Color.White.copy(alpha=if(i%3==0).55f else .3f)
                    drawCircle(glint,radius=(if(i%3==0)1.3.dp else .8.dp).toPx(),center=Offset(x,y))
                    if(i%4==0){
                        val arm=2.dp.toPx()
                        drawLine(glint,Offset(x-arm,y),Offset(x+arm,y),strokeWidth=.7.dp.toPx())
                        drawLine(glint,Offset(x,y-arm),Offset(x,y+arm),strokeWidth=.7.dp.toPx())
                    }
                }
            }
        }else drawRoundRect(trackColor,cornerRadius=CornerRadius(radius),size=filledSize)
        if(!ultra)for(i in levels.indices){val x=start+(end-start)*i/levels.lastIndex;drawCircle(if(i<=index)surface.copy(alpha=0.28f) else muted.copy(alpha=0.28f),radius=(if(compact)2.dp else 3.dp).toPx(),center=Offset(x,radius))}
        val thumbRadius=(radius-3.dp.toPx())*thumbScale
        drawCircle(trackColor.copy(alpha=0.12f),radius=thumbRadius+2.dp.toPx(),center=Offset(thumbX,radius+1.dp.toPx()))
        drawCircle(surface,radius=thumbRadius,center=Offset(thumbX,radius))
        drawCircle(trackColor,radius=thumbRadius,center=Offset(thumbX,radius),style=Stroke(2.dp.toPx()))
    }
}
}
@Composable internal fun NativeModelControls(
    models:List<NativeModel>,model:NativeModel?,effort:String,fast:Boolean?,showFast:Boolean,fastEnabled:Boolean,
    showModels:Boolean,onShowModels:(Boolean)->Unit,onModel:(String)->Unit,onEffort:(String)->Unit,onFast:()->Unit,onSettings:(()->Unit)?,
    effortLoading:Boolean=false,effortError:String="",onReloadEfforts:(()->Unit)?=null,recentIds:List<String> = emptyList()
){
    val routeHints=remember(models){nativeModelRouteHints(models)}
    AnimatedContent(showModels,Modifier.padding(8.dp).testTag("modelControls"),transitionSpec={
        (fadeIn(tween(140,easing=ControlEase))+slideInHorizontally(tween(180,easing=ControlEase)){if(targetState)it/12 else -it/12})
            .togetherWith(fadeOut(tween(90,easing=ControlEase))+slideOutHorizontally(tween(140,easing=ControlEase)){if(targetState)-it/12 else it/12})
            .using(SizeTransform(clip=true){_,_->spring(dampingRatio=1f,stiffness=1000f)})
    },contentAlignment=Alignment.TopStart,label="modelMenuPage"){modelsVisible->Column{
        if(modelsVisible){
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                IconButton(onClick={onShowModels(false)},modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_arrow_left,"返回思考强度",Modifier.size(17.dp),Muted)}
                Text("选择模型",fontSize=13.sp,color=Muted)
            }
            var modelQuery by remember{mutableStateOf("")}
            Entry(modelQuery,{modelQuery=it},"搜索模型")
            val searching=modelQuery.isNotBlank()
            val ranked=models.map{it to fuzzyModelScore(modelQuery,it.id,it.name,listOfNotNull(it.providerName,it.providerId).joinToString(" "))}
                .filter{it.second>=0}.sortedWith(compareBy({-it.second},{it.first.id})).map{it.first}
            val recents=if(searching)emptyList() else recentIds.mapNotNull{id->models.find{it.id==id}}.distinct()
            val recentSet=recents.map{it.id}.toSet()
            @Composable fun modelRow(item:NativeModel){
                val compact=nativeCompactModelLabel(item)
                val detail=listOfNotNull(nativeModelProviderLabel(item),routeHints[item.id]).joinToString(" · ")
                Row(Modifier.fillMaxWidth().clip(Radius.MenuItem).background(if(item.id==model?.id)Wash else Color.Transparent).clickable{onModel(item.id)}.padding(horizontal=12.dp,vertical=11.dp),verticalAlignment=Alignment.CenterVertically){
                    NativeModelBrandMark(compact,18.dp,Ink,Modifier.padding(end=8.dp))
                    Column(Modifier.weight(1f)){
                        Text(compact.text,fontSize=14.sp,color=Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
                        if(detail.isNotBlank())Text(detail,Modifier.padding(top=3.dp),fontSize=11.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    if(item.id==model?.id)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(16.dp),Accent)
                }
            }
            Column(Modifier.heightIn(max=240.dp).verticalScroll(rememberScrollState()).testTag("modelList")){
                if(searching){
                    ranked.forEach{item->modelRow(item)}
                    if(ranked.isEmpty())Text("没有匹配的模型",Modifier.fillMaxWidth().padding(12.dp),fontSize=13.sp,color=Muted)
                }else{
                    if(recents.isNotEmpty()){
                        Text("常用",Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=8.dp).testTag("modelRecents"),fontSize=11.sp,fontWeight=FontWeight.Medium,color=Muted)
                        recents.forEach{item->modelRow(item)}
                    }
                    nativeModelGroups(models.filter{it.id !in recentSet}).forEach{group->
                        if(group.name.isNotBlank())Text(group.name,Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=8.dp).testTag("modelProvider:${group.id}"),fontSize=11.sp,fontWeight=FontWeight.Medium,color=Muted)
                        group.models.forEach{item->
                        val compact=nativeCompactModelLabel(item)
                        val detail=listOfNotNull(nativeModelProviderLabel(item).takeIf{group.name.isBlank()},routeHints[item.id]).joinToString(" · ")
                        Row(Modifier.fillMaxWidth().clip(Radius.MenuItem).background(if(item.id==model?.id)Wash else Color.Transparent).clickable{onModel(item.id)}.padding(horizontal=12.dp,vertical=11.dp),verticalAlignment=Alignment.CenterVertically){
                            NativeModelBrandMark(compact,18.dp,Ink,Modifier.padding(end=8.dp))
                            Column(Modifier.weight(1f)){
                                Text(compact.text,fontSize=14.sp,color=Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
                                if(detail.isNotBlank())Text(detail,Modifier.padding(top=3.dp),fontSize=11.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                            }
                            if(item.id==model?.id)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(16.dp),Accent)
                        }
                        }
                    }
                    if(models.isEmpty())Text("没有可用模型",Modifier.fillMaxWidth().padding(12.dp),fontSize=13.sp,color=Muted)
                }
            }
        }else{
            Row(Modifier.fillMaxWidth().heightIn(min=44.dp),verticalAlignment=Alignment.CenterVertically){
                Box(Modifier.width(48.dp),contentAlignment=Alignment.Center){
                    if(showFast){
                        val enabledFast=fast==true
                        IconToggleButton(checked=enabledFast,onCheckedChange={onFast()},enabled=fastEnabled,
                            modifier=Modifier.size(40.dp).semantics{contentDescription=if(enabledFast)"Fast 已开启" else "Fast 已关闭"}.testTag("fastToggle")){
                            Box(Modifier.size(28.dp).clip(Radius.MenuItem).background(if(enabledFast)Accent else Wash),contentAlignment=Alignment.Center){
                                ModernIcon(R.drawable.ic_lucide_zap,null,Modifier.size(16.dp),if(enabledFast)Color.White else Muted)
                            }
                        }
                    }
                }
                Column(Modifier.weight(1f).clip(Radius.Button).clickable{onShowModels(true)}.padding(vertical=4.dp),horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(1.dp)){
                    val selectedEffort=effort.takeIf{it in model?.efforts.orEmpty()}.orEmpty()
                    val compactModel=model?.let(::nativeCompactModelLabel)
                    if(!effortLoading&&effortError.isBlank()&&selectedEffort.isNotBlank()&&!isDshEcnuReasoningModel(model))NativeEffortBadge(model,selectedEffort,Modifier.testTag("selectedEffort"))
                    else Text(when{effortLoading->"读取思考强度…";effortError.isNotBlank()->"思考强度读取失败";selectedEffort.isNotBlank()->modelEffortName(model,selectedEffort);else->"无可调思考强度"},Modifier.testTag("selectedEffort"),fontSize=13.sp,lineHeight=15.sp,style=TextStyle(platformStyle=PlatformTextStyle(includeFontPadding=false)),fontWeight=FontWeight.SemiBold,color=if(effortError.isNotBlank())MaterialTheme.colors.error else if(model?.efforts.isNullOrEmpty())Muted else Accent)
                    Row(Modifier.padding(horizontal=3.dp),verticalAlignment=Alignment.CenterVertically){
                        compactModel?.let{label->NativeModelBrandMark(label,16.dp,Muted,Modifier.padding(end=4.dp))}
                        Text(compactModel?.text?:"选择模型",Modifier.weight(1f,false),fontSize=11.sp,lineHeight=13.sp,style=TextStyle(platformStyle=PlatformTextStyle(includeFontPadding=false)),color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                }
                Box(Modifier.width(48.dp),contentAlignment=Alignment.Center){
                    IconButton(onClick={onReloadEfforts?.invoke()?:model?.defaultEffort?.takeIf{it in model.efforts}?.let(onEffort)},enabled=!effortLoading&&(onReloadEfforts!=null||model?.defaultEffort?.let{it in model.efforts&&it!=effort}==true),modifier=Modifier.size(48.dp)){
                        ModernIcon(R.drawable.ic_lucide_rotate_cw,if(onReloadEfforts!=null)"重新读取思考强度" else "恢复默认思考强度",Modifier.size(14.dp),Muted)
                    }
                }
            }
            if(effortError.isNotBlank())Text(effortError,Modifier.padding(horizontal=12.dp,vertical=5.dp),fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=3,overflow=TextOverflow.Ellipsis)
            if(!effortLoading&&effortError.isBlank())EffortSlider(model?.efforts.orEmpty(),effort,onEffort,compact=true,showLabel=false,model=model)
            if(onSettings!=null){
            Divider(Modifier.padding(top=3.dp,bottom=2.dp),color=Ink.copy(alpha=0.06f))
            Row(Modifier.fillMaxWidth().height(34.dp).clip(Radius.Button).clickable(onClick=onSettings).padding(horizontal=10.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_sliders_horizontal,null,Modifier.size(15.dp),Muted)
                Text("权限与更多设置",Modifier.padding(start=7.dp),fontSize=12.sp,color=Muted)
            }
            }
        }
    }}
}
@Composable internal fun NativeSubmissionNotice(message:String,check:()->Unit,dismiss:()->Unit,clear:()->Unit){
    NativeNoticeSurface(AppColor.StatusWarning,Modifier.fillMaxWidth().padding(horizontal=12.dp).testTag("submissionNotice")){
    Row(Modifier.fillMaxWidth().padding(start=12.dp),verticalAlignment=Alignment.CenterVertically){
        Text(message,Modifier.weight(1f),fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)
        TextButton(onClick=check,contentPadding=PaddingValues(horizontal=7.dp)){Text("检查",fontSize=12.sp)}
        TextButton(onClick=clear,contentPadding=PaddingValues(horizontal=7.dp)){Text("清除待发",fontSize=12.sp)}
        IconButton(onClick=dismiss,modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭提交提示",Modifier.size(16.dp),Muted)}
    }
    }
}
@Composable private fun ActionRow(icon:Int,label:String,danger:Boolean=false,modifier:Modifier=Modifier,action:()->Unit){
    val color=if(danger)AppColor.Danger else Ink
    Row(modifier.fillMaxWidth().clip(Radius.Button).clickable(onClick=action).padding(vertical=7.dp,horizontal=8.dp),verticalAlignment=Alignment.CenterVertically){Box(Modifier.size(38.dp).clip(Radius.MenuItem).background(Wash),contentAlignment=Alignment.Center){ModernIcon(icon,null,Modifier.size(19.dp),color)};Text(label,color=color,fontSize=15.sp,modifier=Modifier.padding(start=12.dp))}
}
// Pi extension UI state (B10): setStatus rows and setWidget blocks render as
// quiet surfaces beside the composer. `below` picks the belowComposer widgets;
// everything else (statuses + aboveComposer widgets) belongs above the input.
@Composable internal fun NativeExtStatePanel(extUi:NativeExtUi,below:Boolean,modifier:Modifier=Modifier){
    val statuses=extUi.statuses
    val widgets=extUi.widgets.filterValues{widget->(widget.placement=="belowComposer")==below}
    if(statuses.isEmpty()&&widgets.isEmpty())return
    Column(modifier.fillMaxWidth().padding(horizontal=12.dp),verticalArrangement=Arrangement.spacedBy(3.dp)){
        if(!below)statuses.forEach{(key,text)->
            Row(Modifier.fillMaxWidth().clip(Radius.Field).background(Ink.copy(alpha=.055f)).padding(horizontal=10.dp,vertical=4.dp).testTag("extStatusRow"),verticalAlignment=Alignment.CenterVertically){
                Text("$key：",fontSize=12.sp,color=Muted)
                Text(text,fontSize=12.sp,color=Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
            }
        }
        widgets.forEach{(key,widget)->
            Column(Modifier.fillMaxWidth().clip(Radius.Field).background(Ink.copy(alpha=.055f)).padding(horizontal=10.dp,vertical=6.dp)){
                Text(key,fontSize=11.sp,color=Muted)
                widget.lines.forEach{line->Text(line,fontSize=12.sp,lineHeight=17.sp,color=Ink)}
            }
        }
    }
}

// Pi conversation branch tree (D): pick a native entry, fork the session there
// and switch to the new thread. The list comes from Pi's own session file.
@Composable internal fun NativeBranchTreeSheet(vm:NativeViewModel,threadId:String,onClose:()->Unit){
    var entries by remember(threadId){mutableStateOf<List<NativeBranchEntry>?>(null)}
    var loadError by remember(threadId){mutableStateOf("")}
    var forkError by remember(threadId){mutableStateOf("")}
    var forking by remember{mutableStateOf<String?>(null)}
    LaunchedEffect(threadId){
        try{entries=vm.desktopGateway().nativeBranchEntries(threadId)}
        catch(e:java.util.concurrent.CancellationException){throw e}
        catch(e:Exception){loadError=e.message.orEmpty();entries=emptyList()}
    }
    Sheet("会话分支树",onClose,stableHeight=true,bodyScrollState=null,contentHorizontalPadding=16.dp){
        Column(Modifier.fillMaxWidth()){
            if(entries==null){
                Text("正在读取会话消息…",Modifier.fillMaxWidth().padding(vertical=18.dp),fontSize=13.sp,color=Muted)
            }else if(loadError.isNotBlank()){
                Text(if(loadError.isNotBlank())loadError else "读取失败",Modifier.fillMaxWidth().padding(vertical=10.dp),fontSize=13.sp,color=MaterialTheme.colors.error)
                TextButton(onClick=onClose){Text("关闭")}
            }else if(entries!!.isEmpty()){
                Text("该会话还没有可分支的消息",Modifier.fillMaxWidth().padding(vertical=18.dp),fontSize=13.sp,color=Muted)
            }else{
                if(forkError.isNotBlank())Text(forkError,Modifier.fillMaxWidth().padding(vertical=6.dp),fontSize=12.sp,color=MaterialTheme.colors.error)
                Column(Modifier.weight(1f,fill=false).heightIn(max=460.dp).verticalScroll(rememberScrollState()).testTag("branchTreeList"),verticalArrangement=Arrangement.spacedBy(6.dp)){
                    entries!!.forEach{entry->
                        Row(Modifier.fillMaxWidth().clip(Radius.Field).background(Ink.copy(alpha=.055f)).padding(horizontal=10.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
                            Column(Modifier.weight(1f)){
                                Row(verticalAlignment=Alignment.CenterVertically){
                                    Text(if(entry.role=="user")"用户" else "助手",fontSize=11.sp,fontWeight=FontWeight.SemiBold,color=Muted)
                                    if(entry.timestamp.isNotBlank())Text(" · "+nativeBranchTime(entry.timestamp),Modifier.padding(start=4.dp),fontSize=11.sp,color=Muted)
                                }
                                Text(entry.text.ifBlank{"（无文本内容）"},Modifier.padding(top=2.dp),fontSize=13.sp,maxLines=2,overflow=TextOverflow.Ellipsis,color=Ink)
                            }
                            TextButton(onClick={if(forking!=null)return@TextButton;forking=entry.id;forkError="";vm.forkConversation(entry.id,threadId){ok->
                                    if(ok){onClose()}else{forking=null;forkError=vm.threadToolError;if(forkError.isNotBlank())vm.dismissThreadToolError()}
                                }},enabled=forking==null,modifier=Modifier.testTag("branchFrom:${entry.id}")){Text(if(forking==entry.id)"正在创建…" else "从此分支")}
                        }
                    }
                }
            }
        }
    }
}
private fun nativeBranchTime(timestamp:String):String=try{
    java.text.SimpleDateFormat("MM-dd HH:mm",java.util.Locale.getDefault()).format(java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss",java.util.Locale.US).apply{setTimeZone(java.util.TimeZone.getTimeZone("UTC"))}.parse(timestamp.take(19))!!)
}catch(_:Exception){timestamp.take(16)}

@Composable internal fun Sheet(title:String,close:()->Unit,stableHeight:Boolean=false,inPlace:Boolean=false,dismissEnabled:Boolean=true,bodyScrollState:ScrollState?=rememberScrollState(),onBack:(()->Boolean)?=null,onEntered:()->Unit={},contentHorizontalPadding:androidx.compose.ui.unit.Dp=20.dp,titleContent:(@Composable ()->Unit)?=null,bodyPadding:PaddingValues=PaddingValues(top=8.dp,bottom=24.dp),body:@Composable ColumnScope.()->Unit){
    val height=LocalConfiguration.current.screenHeightDp.dp*0.85f
    val density=LocalDensity.current
    val bottomGap=with(density){16.dp.toPx()}
    val sheetBase=LocalNativeTheme.current.geometry.panel.dp
    val imeVisible=WindowInsets.ime.getBottom(density)>0
    // The physical corner is reported for the display, so it only transfers to a
    // sheet that reaches the edge. The gap subtracted is the larger of the sheet's
    // horizontal and vertical distance from that edge; a centered or wide panel
    // therefore keeps the designed radius instead of drawing an unrelated curve.
    var adaptedBottom by remember(LocalConfiguration.current,density){mutableStateOf<Pair<Dp,Dp>?>(null)}
    fun adaptBottomCorners(coords:androidx.compose.ui.layout.LayoutCoordinates,view:android.view.View){
        if(android.os.Build.VERSION.SDK_INT<31||imeVisible){adaptedBottom=null;return}
        val insets=view.rootWindowInsets
        val bounds=coords.boundsInWindow()
        val root=view.rootView
        val verticalGap=(root.height-bounds.bottom).coerceAtLeast(0f)
        val leftPx=insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_BOTTOM_LEFT)?.radius?.takeIf{it>0}?:0
        val rightPx=insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_BOTTOM_RIGHT)?.radius?.takeIf{it>0}?:0
        val left=nativeAdoptedCornerRadius(leftPx,bounds.left.toFloat(),verticalGap,sheetBase,density)
        val right=nativeAdoptedCornerRadius(rightPx,(root.width-bounds.right).toFloat(),verticalGap,sheetBase,density)
        val next=if(left!=sheetBase||right!=sheetBase)left to right else null
        if(next!=adaptedBottom)adaptedBottom=next
    }
    val bottomLeft=maxOf(sheetBase,if(imeVisible)sheetBase else adaptedBottom?.first?:sheetBase)
    val bottomRight=maxOf(sheetBase,if(imeVisible)sheetBase else adaptedBottom?.second?:sheetBase)
    val sheetShape=AbsoluteRoundedCornerShape(topLeft=sheetBase,topRight=sheetBase,bottomRight=bottomRight,bottomLeft=bottomLeft)
    val scope=rememberCoroutineScope()
    val onClose by rememberUpdatedState(close)
    val readyAction by rememberUpdatedState(onEntered)
    val backAction by rememberUpdatedState(onBack)
    val canDismiss by rememberUpdatedState(dismissEnabled)
    var panelHeight by remember{mutableIntStateOf(0)}
    var offset by remember{mutableFloatStateOf(with(density){height.toPx()}+bottomGap)}
    val backdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
    val overlayScene=rememberNativeGlassBackdrop(LocalNativeGlassMode.current)
    val parentMotion=LocalNativeGlassMotion.current
    val samplingMotion=remember(parentMotion){{parentMotion();offset}}
    var entered by remember{mutableStateOf(false)}
    var closing by remember{mutableStateOf(false)}
    var motionJob by remember{mutableStateOf<kotlinx.coroutines.Job?>(null)}
    var animating by remember{mutableStateOf(false)}
    var motionVelocity by remember{mutableFloatStateOf(0f)}
    var entranceReady by remember{mutableStateOf(false)}
    fun revealContent(){if(!entranceReady&&!closing){entranceReady=true;readyAction()}}
    fun moveTo(target:Float,velocity:Float=motionVelocity,entering:Boolean=false,finished:()->Unit={}){
        motionJob?.cancel()
        val animation=scope.launch(start=kotlinx.coroutines.CoroutineStart.LAZY){
            try{
                animate(offset,target,initialVelocity=velocity,animationSpec=if(entering)tween(240,easing=ControlEase)else spring(dampingRatio=1f,stiffness=if(closing)1200f else 900f,visibilityThreshold=1f)){value,speed->offset=value.coerceAtLeast(0f);motionVelocity=speed}
                finished()
            }finally{if(motionJob===kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]){motionJob=null;animating=false;motionVelocity=0f}}
        }
        motionJob=animation;animating=true;animation.start()
    }
    LaunchedEffect(backdrop){
        // Initial dialog measurement and async content can change height before
        // the first frame. They must not cancel entry and leave a hidden modal.
        snapshotFlow{panelHeight}.first{it>0}
        awaitNativeGlassBackdrop(backdrop)
        if(!closing){
            offset=panelHeight+bottomGap;entered=true
            withFrameNanos{}
            if(!closing)moveTo(0f,entering=true){revealContent()}
        }
    }
    fun dismiss(velocity:Float=0f){
        if(closing||!canDismiss)return
        closing=true
        moveTo(panelHeight+bottomGap,if(velocity!=0f)velocity else motionVelocity){onClose()}
    }
    fun settle(velocity:Float=0f){
        moveTo(0f,velocity){revealContent()}
    }
    val drag=rememberDraggableState{amount->if(!closing&&canDismiss)offset=(offset+amount).coerceAtLeast(0f)}
    val dragHandle=Modifier.draggable(drag,Orientation.Vertical,enabled=canDismiss&&!closing,startDragImmediately=animating,
        onDragStarted={motionJob?.cancel();motionJob=null;animating=false;motionVelocity=0f},
        onDragStopped={velocity->if(!closing){
            val distance=minOf(with(density){64.dp.toPx()},panelHeight*0.35f)
            val fling=velocity>with(density){900.dp.toPx()}&&offset>with(density){12.dp.toPx()}
            if(canDismiss&&(offset>distance||fling))dismiss(velocity) else settle(velocity)
        }})
    NativeSheetLayer(inPlace,title,{if(canDismiss&&!closing&&backAction?.invoke()!=true)dismiss()}){
        val sheetView=LocalView.current
        Box(Modifier.fillMaxSize().nativeGlassSource(overlayScene,underlay=backdrop)){
            Box(Modifier.matchParentSize().testTag("sheetScrim").drawBehind{drawRect(Color.Black.copy(alpha=0.32f*(1f-offset/(panelHeight+bottomGap)).coerceIn(0f,1f)))}.clickable(enabled=canDismiss,interactionSource=remember{MutableInteractionSource()},indication=null,onClick={dismiss()}))
            Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.ime.union(WindowInsets.systemBars)),contentAlignment=Alignment.BottomCenter){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides backdrop,LocalNativeOverlayBackdrop provides overlayScene,LocalNativeGlassMotion provides samplingMotion){
            NativeGlassSurface(shape=sheetShape,color=MaterialTheme.colors.surface,kind=NativeGlassKind.SHEET,border=BorderStroke(1.dp,GlassEdge),modifier=Modifier.padding(horizontal=8.dp,vertical=8.dp).widthIn(max=720.dp).fillMaxWidth().then(if(stableHeight)Modifier.height(height) else Modifier.heightIn(max=height)).onSizeChanged{panelHeight=it.height}.onGloballyPositioned{adaptBottomCorners(it,sheetView)}.testTag("sheetPanel").graphicsLayer{alpha=if(entered)1f else 0f;translationY=offset}){
                Column(Modifier.padding(horizontal=contentHorizontalPadding).padding(top=10.dp)){
                    Column(Modifier.fillMaxWidth().testTag("sheetDragHeader")){
                        Box(Modifier.fillMaxWidth().height(14.dp).then(dragHandle),contentAlignment=Alignment.TopCenter){Box(Modifier.size(32.dp,4.dp).clip(Radius.Tiny).background(Ink.copy(alpha=0.14f)))}
                        // Keep the close button outside the immediate drag region during entry.
                        Row(Modifier.padding(bottom=8.dp),verticalAlignment=Alignment.CenterVertically){
                            Box(Modifier.weight(1f).heightIn(min=48.dp).wrapContentHeight().then(dragHandle)){
                                if(titleContent!=null)titleContent() else Text(title,fontSize=20.sp,fontWeight=FontWeight.SemiBold)
                            }
                            NativeOverlayClose({dismiss()},enabled=canDismiss)
                        }
                    }
                    Column(Modifier.weight(1f,fill=bodyScrollState==null).then(bodyScrollState?.let{Modifier.verticalScroll(it)}?:Modifier).padding(bodyPadding),content=body)
                }
            }
            }
            }
        }
    }
}
@Composable private fun NativeSheetLayer(inPlace:Boolean,title:String,back:()->Unit,content:@Composable ()->Unit){
    val host=LocalNativeSheetHost.current
    if(host!=null){NativeSheetRegistration(host){NativeInlineSheetLayer(title,back,content)};return}
    if(inPlace)NativeInlineSheetLayer(title,back,content) else{
        // Compose 1.7's custom-width path caps height to screenHeightDp and
        // resets the window on layout. Use the native full-window constraints.
        Dialog(onDismissRequest=back,properties=DialogProperties(usePlatformDefaultWidth=true,decorFitsSystemWindows=false)){
        NativeDialogSystemBars(Color.Transparent,edgeToEdge=true)
        val window=(LocalView.current.parent as? DialogWindowProvider)?.window
        DisposableEffect(window){window?.let{
            it.setWindowAnimations(0)
            it.setDimAmount(0f)
            // The sheet draws its own scrim; an Android dimming window changes
            // status-bar appearance even when its dim amount is zero.
            it.clearFlags(android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            if(android.os.Build.VERSION.SDK_INT>=30)it.attributes=it.attributes.apply{setFitInsetsTypes(0)}
            androidx.core.view.WindowCompat.setDecorFitsSystemWindows(it,false)
        };onDispose{}}
        content()
    }
    }
}
@Composable private fun NativeInlineSheetLayer(title:String,back:()->Unit,content:@Composable ()->Unit){
    val focus=androidx.compose.ui.platform.LocalFocusManager.current
    if(LocalNativeSheetHost.current==null)NativeSheetWindowPolicy(true)
    LaunchedEffect(Unit){focus.clearFocus()}
    BackHandler(onBack=back)
    Box(Modifier.fillMaxSize().semantics{paneTitle=title}){content()}
}
@Composable private fun NativeAutomationTabsRow(tab:String,onTab:(String)->Unit){
    Row(Modifier.fillMaxWidth().padding(horizontal=16.dp).horizontalScroll(rememberScrollState()).testTag("automationTabs"),horizontalArrangement=Arrangement.spacedBy(8.dp)){
        listOf("scheduled" to "定时任务","workflows" to "工作流","assistant" to "个人助理").forEach{(value,label)->
            val isSelected=value==tab
            Column(
                Modifier.clip(Radius.Button).clickable{if(!isSelected)onTab(value)}
                    .semantics(mergeDescendants=true){selected=isSelected;role=Role.Tab}
                    .padding(horizontal=10.dp,vertical=8.dp),
                horizontalAlignment=Alignment.CenterHorizontally,
            ){
                Text(label,fontSize=15.sp,fontWeight=if(isSelected)FontWeight.SemiBold else FontWeight.Normal,
                    color=if(isSelected)Accent else Muted,maxLines=1)
                Spacer(Modifier.height(6.dp))
                Box(Modifier.width(28.dp).height(3.dp).clip(CircleShape).background(if(isSelected)Accent else Color.Transparent))
            }
        }
    }
}
@Composable private fun NativeAutomationPage(
    vm:NativeViewModel,onClose:()->Unit,tab:String,onTab:(String)->Unit,
    focusWorkflowId:String="",focusRunId:String="",onOpenStudioWorkflow:((String)->Unit)?=null,
    onOpenThread:((ThreadRecord)->Unit)?=null,
){
    val connected=vm.state.connected
    val scheduledAvailable=connected&&"automations" in vm.state.capabilities
    LaunchedEffect(tab,connected,scheduledAvailable){
        if(tab=="scheduled"&&scheduledAvailable)vm.loadAutomations(open=false)
    }
    // 直接以子页内容渲染唯一一层 NativeManagementPage：列表态标题只有「自动化」、
    // 右侧放子页 actions，pinnedContent 放页签行 + 子页自己的 pinned；编辑/新建与
    // 运行详情用子页标题与返回。固定区走正常流独占实测高度，内容层不再领顶部留白。
    val frame:NativeAutomationFrame={title,subtitle,back,actions,pinned,body->
        val subpage=title=="新建任务"||title=="编辑任务"||title=="新建工作流"||title=="运行详情"
        NativeManagementPage(
            title=if(subpage)title else "自动化",
            subtitle="",
            onBack=back,
            modifier=Modifier.testTag(when(title){"运行详情"->"workflowDetailPage";"新建任务","编辑任务"->"automationEditorPage";"新建工作流"->"workflowNewPage";else->"automationPage"}),
            actions=actions,
            stackedHeader=true,
            pinnedContent={
                NativeAutomationTabsRow(tab,onTab)
                pinned()
            },
            content=body,
        )
    }
    val tabHolder=rememberSaveableStateHolder()
    // 按页签分开保存状态持有者：切到另一页签时本页签的草稿与编辑状态不丢。
    tabHolder.SaveableStateProvider(tab){
        if(tab=="assistant"){
            NativeAssistantManagement(vm,onClose){NativeAutomationTabsRow(tab,onTab)}
        }else if(tab=="workflows"){
            NativeWorkflows(vm,onClose,focusWorkflowId,focusRunId,onOpenStudioWorkflow,onOpenThread=onOpenThread,frame=frame)
        }else if(connected&&!scheduledAvailable){
            NativeManagementPage("自动化","",onClose,modifier=Modifier.testTag("automationPage"),stackedHeader=true,pinnedContent={
                NativeAutomationTabsRow(tab,onTab)
            }){
                Column(Modifier.padding(horizontal=16.dp,vertical=12.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                    WorkflowNotice("当前网关不支持定时任务",isError=true)
                    Text("可切换到「工作流」页签继续使用",fontSize=13.sp,color=Muted)
                }
            }
        }else{
            NativeAutomations(vm,onClose,frame=frame)
        }
    }
}
@OptIn(ExperimentalMaterialApi::class)
@Composable fun NativeApp(vm:NativeViewModel,pairPrompt:NativePairPromptModel?=null){
    // NativeMessages observes the live timeline directly. A text delta alone
    // should not recompose the drawer, toolbar, input and all their menus.
    val s=remember(vm){derivedStateOf(structuralEqualityPolicy()){
        val live=vm.state
        if(live.events.isEmpty())live else live.copy(events=emptyList())
    }}.value
    val currentThread=remember(s.threads,s.threadId){s.threads.find{it.id==s.threadId}}
    val wideLayout=LocalConfiguration.current.screenWidthDp>=840
    var wideSidebarOpen by rememberSaveable{mutableStateOf(true)}
    val readOnly=nativeReadOnlyThreadId(s.threadId)||currentThread?.readOnly==true
    val home=s.threadId.isEmpty() && vm.state.events.isEmpty() && !s.sending && !s.loadingHistory
    val drawer=rememberNativeDrawerState()
    val sidebarIsVisible=if(wideLayout)wideSidebarOpen else drawer.isOpen
    DisposableEffect(sidebarIsVisible,s.connected,s.activeAddress){
        vm.setSidebarVisible(sidebarIsVisible&&s.connected)
        onDispose{vm.setSidebarVisible(false)}
    }
    LaunchedEffect(wideLayout){if(wideLayout)drawer.close()}
    val scope=rememberCoroutineScope()
    val composerFocus=remember{FocusRequester()}
    var settings by remember{mutableStateOf(false)}
    var pairing by rememberSaveable{mutableStateOf(false)}
    var pairingRequest by rememberSaveable{mutableStateOf(0)}
    var pairingSettingsInitially by rememberSaveable{mutableStateOf(false)}
    var remoteDesktopBackToComputer by rememberSaveable{mutableStateOf(false)}
    var workPanel by remember{mutableStateOf("")}
    fun backInWorkspace():Boolean {
        if(workPanel!="文件")return false
        if(s.fileBusy)return s.file!=null
        if(s.file!=null){vm.backToFiles();return true}
        val parent=nativeWorkspaceParentPath(s.filePath,s.fileRootPath)?:return false
        vm.files(parent);return true
    }
    val context=LocalContext.current
    val storagePermission=rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(),vm::storagePermissionResult)
    LaunchedEffect(s.storagePermissionRequired){if(s.storagePermissionRequired)storagePermission.launch(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)}
    val picker=rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()){result->if(result.resultCode==android.app.Activity.RESULT_OK)vm.uploadMedia(nativePickedUris(result.data))}
    val filePicker=rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()){result->if(result.resultCode==android.app.Activity.RESULT_OK)vm.uploadFiles(nativePickedUris(result.data))}
    fun supportsCameraImage():Boolean {
        // Antigravity takes text blocks only, but the gateway hands uploaded images
        // over as local files its read_file tool can open, so camera and gallery
        // stay available there.
        if(!nativeIsAgy(vm.state.harness)&&vm.state.backends.find{it.agent==vm.state.harness}?.supportsImages==false){vm.error("当前助手不支持图片消息；可作为文件附件发送");return false}
        return true
    }
    val takePhoto=rememberNativeCamera(listOf(s.address,s.harness,s.threadId,s.projectId).joinToString("\n"),
        {uri,cleanup->vm.uploadMedia(listOf(uri),cleanup)},vm::error)
    fun chooseAttachment(kind:NativePickKind){
        if(kind==NativePickKind.MEDIA&&!supportsCameraImage())return
        val launcher=if(kind==NativePickKind.MEDIA)picker else filePicker
        val target=nativePickerIntent(context,kind)
        runCatching{launcher.launch(target)}.onFailure{
            if(target.`package`!=null)runCatching{launcher.launch(nativePickerIntent(context,kind,manufacturer=""))}.onFailure{vm.error("无法打开文件选择器")}
            else vm.error("无法打开文件选择器")
        }
    }
    val clipboard=LocalClipboardManager.current
    val haptics=rememberHaptics()
    val preferences=remember{context.getSharedPreferences("appearance",0)}
    var appearance by remember{mutableStateOf(preferences.getString("theme","system")?:"system")}
    fun changeAppearance(value:String){appearance=value;preferences.edit().putString("theme",value).apply()}
    val themeStore=remember(context){NativeThemeStore(context)}
    LaunchedEffect(themeStore){themeStore.load()}
    val themeDefinition=themeStore.state.selected
    val glassMode=themeDefinition.mode
    val effectiveGlass=nativeGlassPolicy(glassMode)
    val themePicker=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->if(uri!=null)scope.launch{themeStore.importTheme(uri)}}
    var themeToExport by remember{mutableStateOf<NativeThemeDefinition?>(null)}
    val themeExporter=rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")){uri->
        val theme=themeToExport;themeToExport=null
        if(uri!=null&&theme!=null)scope.launch{themeStore.exportTheme(uri,theme)}
    }
    var attachmentOpen by remember{mutableStateOf(false)}
    var attachmentDismissedAt by remember{mutableLongStateOf(0L)}
    var projectMenu by remember{mutableStateOf(false)}
    var createProjectOpen by remember{mutableStateOf(false)}
    var addProjectOpen by remember{mutableStateOf(false)}
    var existingProjectPath by remember{mutableStateOf("")}
    var newProjectPath by remember{mutableStateOf("")}
    var newProjectName by remember{mutableStateOf("")}
    var parentMenu by remember{mutableStateOf(false)}
    var connectionOpen by rememberSaveable{mutableStateOf(false)}
    var connectionReady by remember(connectionOpen){mutableStateOf(false)}
    var sessionTab by remember{mutableStateOf("connection")}
    var instructionThread by remember{mutableStateOf("")}
    var instructionAgent by remember{mutableStateOf("codex")}
    var quotaOpen by remember{mutableStateOf(false)}
    var automationSheetThread by remember{mutableStateOf<String?>(null)}
    fun openAutomationSheet(threadId:String){automationSheetThread=threadId}
    var branchTreeThread by remember{mutableStateOf<String?>(null)}
    var huddleConversationsThread by remember(s.threadId,s.connected,s.address,s.activeAddress){mutableStateOf<String?>(null)}
    var networkOpen by remember{mutableStateOf(false)}
    var selectedThread by remember{mutableStateOf<ThreadRecord?>(null)}
    var movingThread by remember{mutableStateOf<ThreadRecord?>(null)}
    val manageThread:(ThreadRecord,String)->Unit={thread,action->when(action){
        "move"->{movingThread=thread;vm.loadThreadSections()}
        "unread"->vm.markThreadUnread(thread)
        "read"->vm.markThreadRead(thread)
        "archive"->vm.archiveThread(thread)
    }}
    var managementPage by rememberSaveable{mutableStateOf("")}
    // 跳转到工作流页时要落到的运行；空值表示正常进入工作流页。
    var workflowStudioTarget by rememberSaveable{mutableStateOf("")}
    var workflowStudioRunTarget by rememberSaveable{mutableStateOf("")}
    var workflowViewerBack by rememberSaveable{mutableStateOf("")}
    var workflowDotTarget by rememberSaveable{mutableStateOf("")}
    var workflowDotProject by rememberSaveable{mutableStateOf("")}
    var workflowDotBack by rememberSaveable{mutableStateOf("")}
    // 统一「自动化」页的页签提升到这里：快捷入口与运行详情返回都能落到正确页签，
    // 页内手动切页签不经过 openManagement，也不会被 automationsVisible 抢回。
    var automationTab by rememberSaveable{mutableStateOf("scheduled")}
    var requestRecordsThreadId by rememberSaveable{mutableStateOf("")}
    var requestRecordsThreadTitle by rememberSaveable{mutableStateOf("")}
    var quotaUsageSource by rememberSaveable{mutableStateOf("all")}
    fun openManagement(page:String){
        // 「automations」/「workflows」都是统一「自动化」页的旧入口别名，只决定初始页签。
        val target=when(page){
            "automations"->{automationTab="scheduled";"automation"}
            "workflows"->{automationTab="workflows";"automation"}
            else->page
        }
        managementPage=target
        if(page=="quota")vm.loadUsage()
        if(target!="automation"&&s.automationsVisible)vm.closeAutomations()
        scope.launch{drawer.close()}
    }
    fun openWorkflowChat(thread:ThreadRecord){
        openManagement("")
        vm.openThread(thread)
    }
    fun openWorkflowViewer(workflowId:String,runId:String,back:String){
        workflowStudioTarget=workflowId
        workflowStudioRunTarget=runId
        workflowViewerBack=back
        openManagement(if(NATIVE_THREAD_ACTIVITY_CAPABILITY in s.capabilities)"workflow-view" else "workflows")
    }
    fun openComputerPage(settingsInitially:Boolean=false){
        pairingSettingsInitially=settingsInitially;pairingRequest++;pairing=true;scope.launch{drawer.close()}
    }
    fun openComputerRemoteDesktop(){
        pairing=false;connectionOpen=false;remoteDesktopBackToComputer=true;openManagement("remote-desktop")
    }
    val chatWorkflowKey=s.address+"|"+s.activeAddress+"|"+s.harness+"|"+s.threadId
    var chatWorkflows by remember(chatWorkflowKey){mutableStateOf<List<NativeChatWorkflow>>(emptyList())}
    val chatWorkflowAvailable=s.connected&&s.threadId.isNotBlank()&&NATIVE_THREAD_ACTIVITY_CAPABILITY in s.capabilities
    LaunchedEffect(chatWorkflowKey,chatWorkflowAvailable,vm.uiForeground,vm.threadWorkflowRevision){
        if(!chatWorkflowAvailable){chatWorkflows=emptyList();return@LaunchedEffect}
        if(!vm.uiForeground)return@LaunchedEffect
        while(vm.uiForeground){
            vm.readThreadWorkflowActivity(s.threadId)?.let{chatWorkflows=it}
            delay(if(chatWorkflows.any{nativeChatWorkflowActive(it.status)})NATIVE_THREAD_ACTIVITY_POLL_MS else NATIVE_THREAD_ACTIVITY_IDLE_POLL_MS)
        }
    }
    LaunchedEffect(s.automationsVisible){
        if(!s.automationsVisible)return@LaunchedEffect
        when(managementPage){
            // 已在统一页内：只把显式「管理」深链落到定时任务页签，不重设 managementPage。
            "automation"->automationTab="scheduled"
            // 工作流查看器与 Bot 页有自己的返回目标，不抢。
            "workflow-view","dot","workflows"->Unit
            else->{automationTab="scheduled";managementPage="automation"}
        }
    }
    LaunchedEffect(managementPage){
        if(managementPage=="automations"||managementPage=="workflows")openManagement(managementPage)
    }
    var modelMenu by remember{mutableStateOf(false)}
    var showModelList by remember{mutableStateOf(false)}
    var commandPanel by remember(s.threadId){mutableStateOf("")}
    var commandGoal by remember(s.threadId){mutableStateOf("")}
    var commandGoalOriginal by remember(s.threadId){mutableStateOf("")}
    var goalOriginal by remember(s.threadId){mutableStateOf("")}
    var goalCommandSaving by remember(s.threadId,commandPanel){mutableStateOf(false)}
    var goalCommandError by remember(s.threadId,commandPanel){mutableStateOf("")}
    var goalEditor by remember(s.threadId){mutableStateOf<String?>(null)}
    var goalSaving by remember(s.threadId){mutableStateOf(false)}
    var goalError by remember(s.threadId){mutableStateOf("")}
    val workspaceProjects=remember(s.projects,s.sidebarProjects){(s.projects+s.sidebarProjects).distinctBy{it.id}}
    val selectedWorkspace=workspaceProjects.find{it.id==s.projectId}

    fun executeCommand(name:String,consumeDraft:Boolean=false){
        if(consumeDraft)vm.draft("")
        when(name){
            "plan"->vm.togglePlan()
            "fast"->vm.toggleFast()
            "compact"->{sessionTab="context";connectionOpen=true;vm.compactContext()}
            "status"->{sessionTab=if(s.threadId.isBlank())"connection" else "context";connectionOpen=true}
            "usage"->{sessionTab="context";connectionOpen=true}
            "model"->{showModelList=true;modelMenu=true}
            "effort"->{showModelList=false;modelMenu=true}
            "permissions"->{vm.loadRemoteApproval();settings=true}
            "new"->{
                val currentPath=s.threads.find{it.id==s.threadId}?.projectPath.orEmpty()
                val currentProject=selectedWorkspace?:workspaceProjects.find{currentPath.isNotBlank()&&nativePath(it.path)==nativePath(currentPath)}
                vm.newThread(currentProject)
            }
            "goal"->{commandGoal=s.threads.find{it.id==s.threadId}?.goal?.objective.orEmpty();commandGoalOriginal=commandGoal;commandPanel=name}
            "pin"->{
                if(s.threadId.isBlank())commandPanel=name
                else {
                    val thread=s.threads.find{it.id==s.threadId}?:ThreadRecord(id=s.threadId)
                    vm.pinThread(thread,thread.pinnedIndex<0)
                }
            }
            else->commandPanel=name
        }
    }
    var projectToolsOpen by remember{mutableStateOf(false)}
    var harnessOpen by remember{mutableStateOf(false)}
    var dismissedApprovalKey by remember(s.address,s.certificateSha256,s.threadId){mutableStateOf("")}
    var openedQuestion by remember(s.address,s.certificateSha256,s.threadId){mutableStateOf("")}
    var ignoreRevision by remember{mutableIntStateOf(0)}
    val pendingApproval=if(s.pendingApprovals.isEmpty())null else remember(vm,s.pendingApprovals,vm.state.events,s.approvals,s.approvalResults,s.threadId,s.desktopAutoApprove,openedQuestion,ignoreRevision){
        val pendingIds=s.pendingApprovals.filter{s.approvalResults[nativeApprovalKey(it.threadId,it.approvalId)].isNullOrEmpty()}.map{it.approvalId}.toSet()
        val pendingPredicate={it:ChatEvent->it.type=="approval.requested"&&it.threadId==s.threadId&&it.approvalId.isNotBlank()&&it.approvalId !in s.approvals&&it.approvalId in pendingIds&&!nativeParentQuestion(it)&&!(s.desktopAutoApprove&&it.approvalType!="question"&&nativeAutoApprovalConfirmation(it.detail))}
        val candidates=vm.state.events.asReversed().asSequence()+s.pendingApprovals.asReversed().asSequence()
        val eligible=candidates.filter(pendingPredicate)
        val manual=if(openedQuestion.isEmpty())null else eligible.firstOrNull{it.approvalId==openedQuestion&&it.approvalType=="question"}
        manual?:eligible.firstOrNull{it.approvalType!="question"||!vm.questionIgnored(it)}
    }
    val pendingApprovalKey=pendingApproval?.let{nativeApprovalKey(it.threadId,it.approvalId)}.orEmpty()
    val approvalSheetVisible=pendingApproval!=null&&pendingApprovalKey!=dismissedApprovalKey&&goalEditor==null&&!settings&&!pairing&&!harnessOpen&&managementPage.isEmpty()&&!networkOpen&&!s.automationsVisible&&workPanel.isEmpty()&&s.pdf==null&&s.markdown==null&&s.openedImage==null
    val questionSheetVisible=approvalSheetVisible&&pendingApproval?.approvalType=="question"
    val sidebarPrefs=remember{context.getSharedPreferences("sidebar",0)}
    var sidebarModuleOrder by remember{mutableStateOf(run{
        val saved=sidebarPrefs.getString("moduleOrder","").orEmpty().split(',').filter{it in sidebarModuleKeys}.distinct().toMutableList()
        if(saved.isNotEmpty()&&"unread" !in saved)saved.add((saved.indexOf("goals")+1).coerceAtLeast(0),"unread")
        (saved+sidebarModuleKeys).distinct()
    })}
    var projectsOpen by remember{mutableStateOf(sidebarPrefs.getBoolean("projects",true))}
    var recentOpen by remember{mutableStateOf(sidebarPrefs.getBoolean("recent",true))}
    var pinnedOpen by remember{mutableStateOf(sidebarPrefs.getBoolean("pinned",true))}
    var goalsOpen by remember{mutableStateOf(sidebarPrefs.getBoolean("goals",true))}
    var unreadOpen by remember{mutableStateOf(sidebarPrefs.getBoolean("unread",true))}
    // Unread status depends on these three lists, not draft or stream updates.
    val unreadResult=remember(vm,s.threadId,s.threads,s.unreadThreads,s.projectThreads){
        if(s.threadId.isBlank())0L else vm.unreadCompletion(s.threadId)
    }
    val agentRows=remember(s.threads,s.projectThreads){(s.threads+s.projectThreads.values.flatMap{it.rows}).distinctBy{it.id}}
    val parentThread=remember(agentRows,s.threadId){conversationParent(agentRows,s.threadId)}
    val expandedProjects=remember{mutableStateMapOf<String,Boolean>()}
    // Hoisted out of the drawer slot: hiding the wide sidebar disposes that
    // slot, and a list state remembered inside it reset the scroll to the top.
    val sidebarList=rememberLazyListState()
    val dark=appearance=="dark" || (appearance=="system"&&isSystemInDarkTheme())
    val activeTheme=remember(themeDefinition,dark){themeDefinition.resolve(dark)}
    val colors=remember(activeTheme){activeTheme.palette.material(dark)}
    SideEffect{(context as? android.app.Activity)?.window?.let{window->
        val controller=androidx.core.view.WindowCompat.getInsetsController(window,window.decorView)
        controller.isAppearanceLightStatusBars=!dark
        controller.isAppearanceLightNavigationBars=!dark
        window.statusBarColor=android.graphics.Color.TRANSPARENT
        window.navigationBarColor=android.graphics.Color.TRANSPARENT
        if(android.os.Build.VERSION.SDK_INT>=29){window.isStatusBarContrastEnforced=false;window.isNavigationBarContrastEnforced=false}
    }}
    NativeThemeProvider(activeTheme,colors) {
        val chatInk=Ink.toArgb();val chatWash=Wash.toArgb();val chatSurface=colors.surface.toArgb()
        val chatRenderer=remember(context,chatInk,chatWash,chatSurface,vm){nativeMarkwon(context,vm::openOutput,chatInk,chatWash,chatSurface)}
        val chatMarkdownCache=remember(chatRenderer){NativeMarkdownRenderCache(chatRenderer,background={nativeMarkwon(context,vm::openOutput,chatInk,chatWash,chatSurface)})}
        val glassBackdrop=rememberNativeGlassBackdrop(effectiveGlass)
        val sheetHost=remember{NativeSheetHost()}
        CompositionLocalProvider(LocalNativeSheetHost provides sheetHost,LocalNativeGlassMode provides effectiveGlass,LocalNativeGlassBackdrop provides glassBackdrop,LocalNativeOverlayBackdrop provides glassBackdrop,LocalContentColor provides colors.onSurface,LocalChatMarkwon provides chatRenderer,LocalChatMarkdownCache provides chatMarkdownCache){
        Box(Modifier.fillMaxSize().background(activeTheme.palette.chat)){
        val focusManager=androidx.compose.ui.platform.LocalFocusManager.current
        val keyboardController=LocalSoftwareKeyboardController.current
        val hostView=LocalView.current
        val density=LocalDensity.current
        val imeInsets=WindowInsets.ime
        val imeVisible=imeInsets.getBottom(density)>0
        BackHandler(drawer.isOpen||workPanel.isNotEmpty()||(parentThread!=null&&!imeVisible)){
            when{
                drawer.isOpen->scope.launch{drawer.close()}
                workPanel.isNotEmpty()->if(!backInWorkspace())workPanel=""
                else->parentThread?.let(vm::openThread)
            }
        }
        var openingDrawer by remember{mutableStateOf(false)}
        fun dismissDrawerIme(){
            focusManager.clearFocus(force=true)
            keyboardController?.hide()
            (context.getSystemService(android.content.Context.INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager)?.hideSoftInputFromWindow(hostView.windowToken,0)
        }
        fun openDrawer(){
            if(wideLayout){wideSidebarOpen=!wideSidebarOpen;return}
            if(openingDrawer||drawer.isOpen)return
            openingDrawer=true
            dismissDrawerIme()
            scope.launch{try{
                drawer.open()
            }finally{openingDrawer=false}}
        }
        LaunchedEffect(drawer.targetValue){if(drawer.targetValue==DrawerValue.Open)dismissDrawerIme()}
        var drawerRadius by remember(LocalConfiguration.current,density,wideLayout){mutableStateOf(32.dp)}
        Box(Modifier.fillMaxSize().focusProperties{canFocus=!sheetHost.visible}.semantics{if(sheetHost.visible)invisibleToUser()}){
        NativeAdaptiveDrawer(expanded=wideLayout,sidebarVisible=wideSidebarOpen,modifier=Modifier.nativeGlassSource(glassBackdrop).focusProperties{canFocus=!(questionSheetVisible||managementPage.isNotEmpty())}.semantics{if(questionSheetVisible||managementPage.isNotEmpty())invisibleToUser()}.onGloballyPositioned{
            // The resting chat layer covers the whole window, so all four display
            // corners are its outer corners. Read each once per layout and keep one
            // symmetric value: taking the largest reported radius keeps a device
            // that reports a small top corner from skewing the pair, and writing
            // only on change keeps the drag animation out of this path.
            if(!wideLayout&&android.os.Build.VERSION.SDK_INT>=31){
                val insets=hostView.rootWindowInsets
                val reported=maxOf(
                    insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_LEFT)?.radius?:0,
                    insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_RIGHT)?.radius?:0,
                    insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_BOTTOM_LEFT)?.radius?:0,
                    insets?.getRoundedCorner(android.view.RoundedCorner.POSITION_BOTTOM_RIGHT)?.radius?:0,
                )
                val next=nativeAdoptedCornerRadius(reported,0f,0f,32.dp,density)
                if(next!=drawerRadius)drawerRadius=next
            }
        },drawerState=drawer,gesturesEnabled=!imeVisible,drawerBackgroundColor=colors.background,contentBackgroundColor=activeTheme.palette.chat,contentCornerRadius=drawerRadius,scrimColor=Color.Black.copy(alpha=0.06f),drawerContent={
            val config=LocalConfiguration.current
            val compactLandscape=config.orientation==android.content.res.Configuration.ORIENTATION_LANDSCAPE&&config.screenWidthDp>=600
            Column(Modifier.fillMaxSize().systemBarsPadding().padding(horizontal=12.dp,vertical=if(compactLandscape)4.dp else 8.dp)){
                var query by remember{mutableStateOf("")}
                var searchOpen by remember{mutableStateOf(false)}
                var searchFocused by remember{mutableStateOf(false)}
                var cloudErrorOpen by remember{mutableStateOf(false)}
                val searchFocus=remember{FocusRequester()}
                val searchAvailable=sidebarIsVisible&&(wideLayout||drawer.targetValue==DrawerValue.Open)
                fun closeSearch(){
                    if(searchFocused)dismissDrawerIme()
                    query=""
                    searchOpen=false
                }
                BackHandler(searchOpen&&searchAvailable&&!imeVisible&&!sheetHost.visible&&managementPage.isEmpty()&&!questionSheetVisible){closeSearch()}
                NativeSidebarReachability(enabled=sidebarIsVisible&&!imeVisible&&!searchOpen,modifier=Modifier.weight(1f)){
                Row(Modifier.fillMaxWidth().padding(bottom=6.dp),verticalAlignment=Alignment.CenterVertically){
                    Box(Modifier.weight(1f)){
                        Row(Modifier.heightIn(min=48.dp).clip(Radius.Field).clickable{harnessOpen=true}.padding(horizontal=12.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){NativeHarnessIcon(s.harness,Modifier.padding(end=10.dp).size(22.dp),Ink);Text(nativeAgentName(s.harness),Modifier.weight(1f,fill=false),fontSize=17.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis);ModernIcon(R.drawable.ic_lucide_chevron_down,"切换助手",Modifier.padding(start=8.dp).size(16.dp),Muted)}
                        ModernDropdown(harnessOpen,{harnessOpen=false},240.dp){
                            Column(Modifier.padding(6.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                                nativeHarnesses.filter{it !in vm.hiddenHarnesses}.forEach{key->
                                        val available=nativeBackendAvailable(key,s.models,s.backends)
                                        val selected=key==s.harness
                                        Row(Modifier.fillMaxWidth().heightIn(min=48.dp).clip(Radius.MenuItem).background(if(selected)Ink.copy(alpha=.07f) else Color.Transparent).clickable{if(vm.switchHarness(key)){workPanel="";harnessOpen=false}}.padding(horizontal=12.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
                                            NativeHarnessIcon(key,Modifier.size(22.dp),if(available)Ink else Muted)
                                            Column(Modifier.weight(1f).padding(start=8.dp)){
                                                Text(nativeAgentName(key),fontSize=16.sp,color=if(available)Ink else Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                                                if(!available)Text(if(key=="agy-desktop"&&nativeBackendCanStart(key,s.backends))"未启动" else nativeBackendStatusLabel(nativeBackendReason(key,s.models,s.backends)),fontSize=10.sp,color=Muted,maxLines=1)
                                            }
                                            if(selected)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(14.dp),Muted)
                                        }
                                }
                            }
                        }
                    }
                    IconButton(onClick={if(wideLayout)wideSidebarOpen=false else scope.launch{drawer.close()}}){ModernIcon(R.drawable.ic_lucide_arrow_left,"收起侧栏",Modifier.size(20.dp),Muted)}
                }
                Row(Modifier.fillMaxWidth().heightIn(min=48.dp).padding(bottom=6.dp),verticalAlignment=Alignment.CenterVertically){
                    if(searchOpen){
                        Entry(query,{query=it},"搜索会话",modifier=Modifier.weight(1f).focusProperties{canFocus=searchAvailable}
                            .onFocusChanged{searchFocused=it.isFocused}.focusRequester(searchFocus).testTag("threadSearchInput"),surface=Wash)
                        IconButton(onClick={closeSearch()}){ModernIcon(R.drawable.ic_lucide_x,"关闭搜索",Modifier.size(20.dp),Muted)}
                    }else{
                        Row(Modifier.weight(1f).heightIn(min=48.dp).clip(Radius.Composer).background(Ink.copy(alpha=.055f)).clickable{
                            val currentPath=s.threads.find{it.id==s.threadId}?.projectPath.orEmpty()
                            val workspace=selectedWorkspace?:workspaceProjects.find{currentPath.isNotBlank()&&nativePath(it.path)==nativePath(currentPath)}
                            vm.newThread(workspace);scope.launch{drawer.close()}
                        }.padding(horizontal=12.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){
                            ModernIcon(R.drawable.ic_lucide_square_pen,null,Modifier.size(18.dp))
                            Text("新会话",Modifier.padding(start=10.dp),fontSize=14.sp,fontWeight=FontWeight.Medium)
                        }
                        IconButton(onClick={searchOpen=true}){ModernIcon(R.drawable.ic_lucide_search,"搜索会话",Modifier.size(20.dp),Muted)}
                    }
                    if("thread-sidebar-filters" in s.capabilities)NativeSidebarFilterMenu(s.threadFilter,sidebarIsVisible,vm::setThreadFilter)
                }
                if(!searchOpen&&NATIVE_THREAD_ACTIVITY_CAPABILITY in s.capabilities){
                    Row(Modifier.fillMaxWidth().heightIn(min=44.dp).clip(Radius.Field).clickable{
                        workflowDotTarget="";workflowDotProject="";workflowDotBack="";openManagement("dot")
                    }.padding(horizontal=12.dp),verticalAlignment=Alignment.CenterVertically){
                        ModernIcon(R.drawable.ic_lucide_bot,null,Modifier.size(19.dp),Ink)
                        Text("Bot",Modifier.padding(start=10.dp),fontSize=14.sp,fontWeight=FontWeight.Medium,color=Ink)
                    }
                }
                LaunchedEffect(searchOpen,searchAvailable){
                    if(searchOpen&&searchAvailable){delay(100);searchFocus.requestFocus()}
                    else if(searchFocused)dismissDrawerIme()
                }
                LaunchedEffect(query,s.harness,s.connected,s.activeAddress,s.threadFilter,sidebarIsVisible){vm.searchRemote(if(s.threadFilter==NativeThreadFilter.ALL&&sidebarIsVisible)query else "",s.harness)}
                DisposableEffect(vm){onDispose{vm.searchRemote("",vm.state.harness)}}
                val searchQuery=query.trim()
                val remoteEnabled=s.threadFilter==NativeThreadFilter.ALL&&searchQuery.length>=2
                val remoteSearch=s.remoteSearch.takeIf{it.query==searchQuery&&it.agent==s.harness}
                    ?:NativeThreadSearch(searchQuery,s.harness,loading=remoteEnabled&&s.connected&&sidebarIsVisible)
                val remoteMatches=if(remoteEnabled)remoteSearch.matches else emptyList()
                // The persistent drawer shares a screen with the streaming chat.
                // Drafts and message deltas must not walk the session list.
                val harnessThreads=remember(s.threads,s.harness){s.threads.filter{nativeThreadAgent(it)==s.harness}}
                val roots=remember(harnessThreads,query,s.threadFilter){sidebarThreadRoots(harnessThreads,query,s.threadFilter)}
                val (pinnedRows,recentRows)=remember(roots){
                    val (pinned,recent)=roots.partition{it.pinnedIndex>=0}
                    pinned.sortedBy{it.pinnedIndex} to recent
                }
                val agentChildren=remember(agentRows){agentRows.filter{it.subagent?.parentThreadId?.isNotBlank()==true}.groupBy{it.subagent!!.parentThreadId}}
                val activeGoals=remember(roots,agentChildren){roots.filter{threadFamilyRunning(it,agentChildren)}}
                val showLiveWork=sidebarIsVisible && (activeGoals.isNotEmpty() || remember(agentRows){agentRows.any(::subagentRunning)})
                LaunchedEffect(showLiveWork,vm.uiForeground,s.connected,s.activeAddress){
                    if(showLiveWork && vm.uiForeground && s.connected)vm.watchHuddleWork()
                }
                val pulseActive=sidebarIsVisible&&(activeGoals.isNotEmpty()||remember(agentRows,s.harness){
                    agentRows.any{(it.status=="running"||it.status=="starting")&&nativeThreadAgent(it)==s.harness}
                })
                val runningPulse=rememberNativeRunningPulse(pulseActive)
                // 项目列表的工作流状态：一次读全部项目，和列表本身并行。前台 + 项目区
                // 可见 + 已连接 + 网关支持才维持同一个轻量整表轮询，一轮读完才排下一轮；
                // 有空闲就慢一点，但不设次数上限，长时间在跑的任务不会被凭空抹掉。
                val projectActivityAvailable=NATIVE_PROJECT_ACTIVITY_CAPABILITY in s.capabilities
                LaunchedEffect(sidebarIsVisible,s.connected,s.activeAddress,projectsOpen,projectActivityAvailable,vm.uiForeground){
                    if(!sidebarIsVisible||!vm.uiForeground)return@LaunchedEffect
                    if(!projectsOpen||!s.connected||!projectActivityAvailable){vm.clearProjectActivity();return@LaunchedEffect}
                    while(true){
                        // 取消或切后台后不再发下一轮请求。
                        if(!vm.uiForeground)break
                        val active=vm.refreshProjectActivity()
                        delay(if(active)NATIVE_PROJECT_ACTIVITY_POLL_MS else NATIVE_PROJECT_ACTIVITY_IDLE_POLL_MS)
                    }
                }
                val unreadRows=remember(s.unreadThreads,query,vm.hiddenHarnesses){s.unreadThreads.filter{thread->
                    nativeThreadAgent(thread) !in vm.hiddenHarnesses&&(query.isBlank()||listOf(thread.title,thread.projectPath,subagentLabel(thread)).any{it.contains(query.trim(),true)})
                }}
                val visibleModules=sidebarModuleOrder.filter{module->when(module){
                    "projects"->s.sidebarProjects.isNotEmpty()||s.projects.isNotEmpty()
                    "goals"->s.threadFilter==NativeThreadFilter.ALL&&activeGoals.isNotEmpty()
                    "unread"->s.threadFilter==NativeThreadFilter.ALL&&(unreadRows.isNotEmpty()||s.moreUnreadThreads||s.unreadThreadsError.isNotBlank())
                    "pinned"->s.threadFilter==NativeThreadFilter.ALL&&pinnedRows.isNotEmpty()
                    else->true
                }}
                fun moveSidebarModule(module:String,direction:Int){
                    val target=visibleModules.getOrNull(visibleModules.indexOf(module)+direction)?:return
                    val from=sidebarModuleOrder.indexOf(module);val to=sidebarModuleOrder.indexOf(target)
                    sidebarModuleOrder=sidebarModuleOrder.toMutableList().apply{removeAt(from);add(to,module)}.toList()
                    sidebarPrefs.edit().putString("moduleOrder",sidebarModuleOrder.joinToString(",")).apply()
                }
                // No placement animation: list refreshes reorder by updatedAt,
                // and animating every move made the selected row slide around.
                val threadRow: @Composable LazyItemScope.(ThreadRecord)->Unit={t->NativeSidebarThread(t,s.threadId,{scope.launch{drawer.close();vm.openThread(it)}},{selectedThread=it},{vm.pinThread(it,it.pinnedIndex<0)},pulse=runningPulse,manage=manageThread,running=threadFamilyRunning(t,agentChildren),huddle=vm.huddleMemberFor(t.id))}
                if(vm.threadToolError.isNotBlank())Row(Modifier.fillMaxWidth().padding(start=12.dp,end=4.dp),verticalAlignment=Alignment.CenterVertically){
                    Text(vm.threadToolError,Modifier.weight(1f),fontSize=12.sp,color=MaterialTheme.colors.error)
                    IconButton(onClick=vm::dismissThreadToolError,modifier=Modifier.size(40.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭提示",Modifier.size(16.dp),Muted)}
                }
                LazyColumn(Modifier.weight(1f).nativeSidebarEdgeFade(sidebarList).testTag("sidebarList"),state=sidebarList,
                    contentPadding=PaddingValues(bottom=activeTheme.material.sidebarFadeDp.dp)){
                    if(s.cloudListError.isNotBlank())item(key="cloudListError"){
                        Text("云端任务：${s.cloudListError}",Modifier.fillMaxWidth().then(if(compactLandscape)Modifier.clip(Radius.Field).clickable{cloudErrorOpen=true} else Modifier).padding(horizontal=12.dp,vertical=if(compactLandscape)6.dp else 12.dp),fontSize=12.sp,color=Muted,maxLines=if(compactLandscape)1 else Int.MAX_VALUE,overflow=TextOverflow.Ellipsis)
                    }
                    visibleModules.forEachIndexed{position,module->
                    val moveUp:(()->Unit)?=if(position>0)({moveSidebarModule(module,-1)}) else null
                    val moveDown:(()->Unit)?=if(position<visibleModules.lastIndex)({moveSidebarModule(module,1)}) else null
                    when(module){
                    "projects"->{
                    item(key="projectsHeading"){SidebarHeading("项目",projectsOpen,moveUp,moveDown){projectsOpen=!projectsOpen;sidebarPrefs.edit().putBoolean("projects",projectsOpen).apply();if(projectsOpen)vm.refreshSidebar()}}
                    if(projectsOpen&&query.isBlank())(s.sidebarProjects.ifEmpty{s.projects}).forEach{p->
                        val expanded=expandedProjects[p.id]?:sidebarPrefs.getBoolean("project:${p.id}",false)
                        item(key="project:${p.id}"){
                            val chevronAngle=animateFloatAsState(if(expanded)90f else 0f,chevronMotion(),label="projectChevron")
                            val activity=nativeProjectActivityFor(s.projectActivity,p.path)
                            Row(Modifier.fillMaxWidth().clip(Radius.Field),verticalAlignment=Alignment.CenterVertically){Row(Modifier.weight(1f).clickable{expandedProjects[p.id]=!expanded;sidebarPrefs.edit().putBoolean("project:${p.id}",!expanded).apply()}.padding(start=12.dp,top=10.dp,bottom=10.dp),verticalAlignment=Alignment.CenterVertically){ModernIcon(R.drawable.ic_lucide_folder,null,Modifier.size(18.dp),Muted);Column(Modifier.weight(1f).padding(start=11.dp)){Text(p.name,Modifier.fillMaxWidth(),fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis);if(activity!=null)NativeProjectActivityMark(activity){openWorkflowViewer(activity.workflowId,activity.runId,"")}};ModernIcon(R.drawable.ic_lucide_chevron_right,null,Modifier.size(18.dp).graphicsLayer{rotationZ=chevronAngle.value},Muted)};ChromeButton(R.drawable.ic_lucide_plus,"在项目中新建",{vm.startInProject(p);scope.launch{drawer.close()}})}
                            LaunchedEffect(expanded,s.harness,p.path,sidebarIsVisible,s.connected,s.threadFilter){if(expanded&&sidebarIsVisible&&s.connected){vm.loadProjectThreads(p)}}
                        }
                        if(expanded){
                            val projectPage=s.projectThreads[s.harness+":"+nativePath(p.path)]
                            items(sidebarThreadRoots(projectPage?.rows?:emptyList(),filter=s.threadFilter),key={"projectThread:${p.id}:${it.id}"}){t->NativeSidebarThread(t,s.threadId,{scope.launch{drawer.close();vm.openThread(it)}},{selectedThread=it},{vm.pinThread(it,it.pinnedIndex<0)},pulse=runningPulse,manage=manageThread,running=threadFamilyRunning(t,agentChildren),huddle=vm.huddleMemberFor(t.id))}
                            if(projectPage?.loading==true)item(key="projectLoading:${p.id}"){Text("加载中…",Modifier.padding(12.dp),fontSize=13.sp,color=Muted)}
                            else if(projectPage?.hasMore==true)item(key="projectMore:${p.id}"){TextButton(onClick={vm.loadProjectThreads(p,true)}){Text("加载更多会话",fontSize=13.sp)}}
                            else if(projectPage?.loaded!=true)item(key="projectLoad:${p.id}"){TextButton(onClick={vm.loadProjectThreads(p)}){Text("加载会话",fontSize=13.sp)}}
                        }
                    }
                    if(projectsOpen&&query.isBlank()&&s.moreProjects)item(key="moreProjects"){TextButton(onClick={vm.loadMoreProjects()},enabled=!s.loadingSidebar,modifier=Modifier.fillMaxWidth()){Text(if(s.loadingSidebar)"加载中…" else "加载更多项目",fontSize=13.sp)}}
                    }
                    "goals"->{
                        item(key="goalsHeading"){SidebarHeading("进行中",goalsOpen,moveUp,moveDown){goalsOpen=!goalsOpen;sidebarPrefs.edit().putBoolean("goals",goalsOpen).apply()}}
                        if(goalsOpen||query.isNotBlank())items(activeGoals,key={"goal:"+it.id}){t->NativeSidebarThread(t,s.threadId,{scope.launch{drawer.close();vm.openThread(it)}},{selectedThread=it},{vm.pinThread(it,it.pinnedIndex<0)},goal=true,pulse=runningPulse,manage=manageThread)}
                    }
                    "unread"->{
                        item(key="unreadHeading"){SidebarHeading("未读会话",unreadOpen,moveUp,moveDown){unreadOpen=!unreadOpen;sidebarPrefs.edit().putBoolean("unread",unreadOpen).apply()}}
                        if(unreadOpen||query.isNotBlank()){
                            items(unreadRows,key={"unread:"+it.id}){t->
                                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                                    NativeHarnessIcon(nativeThreadAgent(t),Modifier.padding(start=12.dp).size(18.dp),Muted)
                                    Box(Modifier.weight(1f)){NativeSidebarThread(t,s.threadId,{scope.launch{drawer.close();vm.openThread(it)}},{selectedThread=it},{vm.pinThread(it,it.pinnedIndex<0)},pulse=runningPulse,manage=manageThread,running=threadFamilyRunning(t,agentChildren),huddle=vm.huddleMemberFor(t.id))}
                                }
                            }
                            if(s.unreadThreadsError.isNotBlank())item(key="unreadError"){TextButton(onClick=vm::refreshUnreadThreads){Text("未读会话刷新失败，点击重试",fontSize=13.sp)}}
                            else if(s.moreUnreadThreads)item(key="moreUnread"){TextButton(onClick=vm::loadMoreUnreadThreads,enabled=!s.loadingUnreadThreads){Text("加载更多未读会话",fontSize=13.sp)}}
                        }
                    }
                    "pinned"->{
                        item(key="pinnedHeading"){SidebarHeading("置顶会话",pinnedOpen,moveUp,moveDown){pinnedOpen=!pinnedOpen;sidebarPrefs.edit().putBoolean("pinned",pinnedOpen).apply()}}
                        if(pinnedOpen||query.isNotBlank())items(pinnedRows,key={"thread:"+it.id},itemContent=threadRow)
                    }
                    "recent"->{
                    if(s.threadFilter!=NativeThreadFilter.ALL){
                        item(key="filteredHeading"){SidebarHeading(if(s.threadFilter==NativeThreadFilter.UNREAD)"未读会话" else "进行中的会话",true,moveUp,moveDown,toggle=null)}
                        items(roots,key={"thread:"+it.id},itemContent=threadRow)
                        if(roots.isEmpty())item(key="noFilteredThreads"){Text(if(s.loadingSidebar)"加载中…" else if(query.isNotBlank())"没有找到会话" else if(s.threadFilter==NativeThreadFilter.UNREAD)"没有未读会话" else "没有运行中的会话",color=Muted,fontSize=14.sp,modifier=Modifier.padding(16.dp))}
                        if(s.moreThreads)item(key="moreThreads"){TextButton(onClick={vm.loadMoreThreads()},enabled=!s.loadingSidebar,modifier=Modifier.fillMaxWidth()){Text(if(s.loadingSidebar)"加载中…" else "加载更多会话",fontSize=13.sp)}}
                    }else{
                    item(key="recentHeading"){SidebarHeading("最近会话",recentOpen,moveUp,moveDown){recentOpen=!recentOpen;sidebarPrefs.edit().putBoolean("recent",recentOpen).apply();if(recentOpen)vm.refreshSidebar()}}
                    if(recentOpen||query.isNotBlank())items(recentRows,key={"thread:"+it.id},itemContent=threadRow)
                    if(recentOpen&&query.isBlank()&&s.moreThreads)item(key="moreThreads"){TextButton(onClick={vm.loadMoreThreads()},enabled=!s.loadingSidebar,modifier=Modifier.fillMaxWidth()){Text(if(s.loadingSidebar)"加载中…" else "加载更多会话",fontSize=13.sp)}}
                    }
                    }
                    }
                    }
                    if(remoteEnabled&&s.connected){
                        item(key="remoteMatchesHeading"){NativeThreadSearchFeedback(remoteSearch,{vm.searchRemote(query,s.harness)})}
                        items(remoteMatches,key={"remote:"+it.threadId}){match->
                            NativeRemoteMatchRow(match){
                                vm.openThread(s.threads.find{it.id==match.threadId}?:ThreadRecord(id=match.threadId,title=match.title,updatedAt=match.updatedAt))
                                scope.launch{drawer.close()}
                            }
                        }
                    }
                    if(query.isNotBlank()&&s.threadFilter==NativeThreadFilter.ALL&&roots.isEmpty()&&unreadRows.isEmpty()&&remoteMatches.isEmpty()&&(!s.connected||!remoteSearch.loading)&&remoteSearch.error.isBlank())item(key="noSidebarResults"){
                        Text(when{!s.connected->"连接电脑后搜索正文";!remoteEnabled->"输入至少 2 个字符搜索正文";else->"没有找到会话"},color=Muted,fontSize=14.sp,modifier=Modifier.padding(16.dp))
                    }
                }
                }
                if(cloudErrorOpen&&s.cloudListError.isNotBlank())NativeAlertDialog(onDismissRequest={cloudErrorOpen=false},title={Text("云端任务")},text={Text(s.cloudListError)},confirmButton={TextButton(onClick={cloudErrorOpen=false}){Text("关闭")}})
                Spacer(Modifier.height(if(compactLandscape)4.dp else 8.dp))
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(4.dp)){
                    NativeSidebarShortcutTile(R.drawable.ic_lucide_gauge,"账号额度",Modifier.weight(1f)){quotaOpen=true}
                    NativeSidebarShortcutTile(R.drawable.ic_lucide_zap,"自动化",Modifier.weight(1f)){workflowStudioTarget="";workflowStudioRunTarget="";openManagement("automation")}
                }
                NativeSidebarAction(R.drawable.ic_lucide_settings,"设置"){openManagement("home")}
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    Box(Modifier.weight(1f)){
                        NativeSidebarAction(R.drawable.ic_lucide_monitor,if(s.connected)"已连接电脑" else "连接电脑",status=if(s.connected)AppColor.StatusOk else AppColor.StatusError){openComputerPage()}
                    }
                    NativeSidebarThemeToggle(appearance,dark,::changeAppearance)
                }
            }
        }) {
            val sideVisible by remember(vm.sideChat){derivedStateOf{vm.sideChat.state.visible}}
            val sideController=vm.sideChat.current
            val splitSide=wideLayout&&!wideSidebarOpen&&sideVisible
            Row(Modifier.fillMaxSize()){
            Column(Modifier.weight(1f).fillMaxHeight().then(if(effectiveGlass.floatingChrome)Modifier else Modifier.background(activeTheme.palette.chat))){
                NativeConversationBody(effectiveGlass.floatingChrome,header={
                val floating=LocalNativeFloatingChrome.current
                Row(Modifier.fillMaxWidth().statusBarsPadding().heightIn(min=56.dp).padding(horizontal=if(floating)12.dp else 8.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(if(floating)6.dp else 0.dp)){
                    ChromeButton(R.drawable.ic_menu_compact,if(wideLayout&&wideSidebarOpen)"收起侧栏" else "展开侧栏",::openDrawer)
                    parentThread?.let{parent->Box(Modifier.testTag("conversationParentBack")){ChromeButton(R.drawable.ic_lucide_arrow_left,"返回上级会话",{vm.openThread(parent)})}}
                    if(!floating)Spacer(Modifier.width(8.dp))
                    if(!home)NativeConversationTitleFrame(Modifier.weight(1f)){
                    Column(Modifier.heightIn(min=if(floating)48.dp else 0.dp).padding(horizontal=if(floating)14.dp else 0.dp,vertical=if(floating)5.dp else 0.dp),verticalArrangement=Arrangement.spacedBy(1.dp,Alignment.CenterVertically)){
                        val thread=currentThread
                        val workspace=selectedWorkspace?.name?:thread?.projectPath?.replace('\\','/')?.trimEnd('/')?.substringAfterLast('/').orEmpty()
                        if(!home)NativeToolbarText(nativeDisplayThreadTitle(thread?.title.orEmpty(),"新会话"),16.sp,20.sp,FontWeight.Medium,Ink,Modifier.testTag("conversationTitle"))
                        if(!home&&workspace.isNotBlank())NativeToolbarText(workspace,12.sp,16.sp,FontWeight.Normal,Muted,Modifier.testTag("conversationWorkspace"))
                    }}else Spacer(Modifier.weight(1f))
                    val connectionLabel=if(s.connected)"已连接电脑" else if(s.connecting)"正在连接电脑" else "未连接电脑"
                    val connectionColor=if(s.connected)AppColor.StatusOk else AppColor.StatusError
                    val tokens=s.usage?.optJSONObject("tokens")
                    val used=tokens?.takeUnless{it.isNull("context")}?.optLong("context")?:tokens?.takeUnless{it.isNull("last")}?.optLong("last")
                    val capacity=s.contextCapacity()
                    val contextReady=s.connected&&s.threadId.isNotBlank()&&used!=null&&capacity!=null&&capacity>0
                    val fraction=if(contextReady)(used!!.toFloat()/capacity!!).coerceIn(0f,1f) else 0f
                    val progress=animateFloatAsState(fraction,tween(240,easing=ControlEase),label="contextRing")
                    val openContext=s.connected&&s.threadId.isNotBlank()&&capacity!=null
                    ChromeControl({sessionTab=if(openContext)"context" else "connection";connectionOpen=true},false,Modifier.testTag("connectionStatus").semantics{contentDescription="连接状态：$connectionLabel"+if(contextReady)"，上下文已用 ${(fraction*100).roundToInt()}%，查看会话状态" else if(openContext)"，查看会话状态" else "，查看连接信息"}){
                        Crossfade(contextReady,animationSpec=tween(150,easing=ControlEase),label="sessionStatusIcon"){showContext->
                            if(showContext){
                                val ringProgress=if(MaterialTheme.colors.isLight)Color.Black else Color.White
                                val ringTrack=ringProgress.copy(alpha=if(MaterialTheme.colors.isLight)0.16f else 0.28f)
                                Box(Modifier.size(21.dp),contentAlignment=Alignment.Center){
                                    Canvas(Modifier.size(14.dp).testTag("statusContextRing")){
                                        val width=1.8.dp.toPx()
                                        drawArc(ringTrack,0f,360f,false,style=Stroke(width))
                                        if(progress.value>0f)drawArc(ringProgress,-90f,progress.value*360f,false,style=Stroke(width))
                                    }
                                }
                            }else ModernIcon(R.drawable.ic_lucide_monitor,null,Modifier.size(21.dp).testTag("statusComputer"),connectionColor)
                        }
                    }
                    if(s.threadId.isNotBlank())NativeConversationAgents(agentRows,s.threadId,vm::openThread,onClose=vm::closeSubagent)
                    var more by remember{mutableStateOf(false)}
                    var moreDismissedAt by remember{mutableLongStateOf(0L)}
                    // The lazy sidebar carries only live children, so the menu
                    // count comes from the family summary and the rows from the
                    // explicit paged dialog. Older gateways keep the in-memory list.
                    // The summary is filtered sidebar data, so a missing or zero
                    // count only hides the number, never the paged archive entry.
                    val lazyHistory="thread-subagent-history" in s.capabilities
                    val finishedAgents=remember(agentRows,s.threadId,lazyHistory){conversationFinishedAgents(agentRows,s.threadId)}
                    val finishedCount=if(lazyHistory)s.subagentHistoryByParent[s.threadId]?:0 else finishedAgents.size
                    val lazyHistoryEntry=lazyHistory&&s.threadId.isNotBlank()&&!nativeReadOnlyThreadId(s.threadId)
                    var conversationAgentsOpen by remember(s.threadId){mutableStateOf(false)}
                    var conversationWorkflowsOpen by remember(chatWorkflowKey){mutableStateOf(false)}
                    Box{
                        ChromeControl({val now=android.os.SystemClock.uptimeMillis();if(more){more=false;moreDismissedAt=now}else if(now-moreDismissedAt>300)more=true},false){Crossfade(more,animationSpec=tween(150,easing=ControlEase),label="menuIcon"){open->ModernIcon(if(open)R.drawable.ic_lucide_x else R.drawable.ic_lucide_ellipsis,if(open)"关闭会话菜单" else "会话菜单",Modifier.size(21.dp))}}
                        ModernDropdown(more,{more=false;moreDismissedAt=android.os.SystemClock.uptimeMillis()},250.dp,placement=NativePopupPlacement.ADJACENT){
                            Column(Modifier.padding(6.dp)){
                                val showCodex=s.connected&&s.harness=="codex"&&s.threadId.isNotBlank()&&!readOnly
                                val showFork=showCodex&&"thread-fork" in s.capabilities
                                val showSide=showCodex&&"thread-side-chat" in s.capabilities
                                val showPiTree=s.connected&&s.harness=="pi"&&s.threadId.isNotBlank()&&!readOnly
                                val showPlan=!readOnly&&s.harness!="codex"&&nativePlanAvailable(s.harness,s.backends)
                                val showGoal=nativeGoalAvailable(s.harness,s.backends)&&s.threadId.isNotBlank()&&!readOnly
                                val showControl=!readOnly||showPlan||showGoal||showSide||showFork||showPiTree
                                val showCollab=lazyHistoryEntry||finishedCount>0||chatWorkflows.isNotEmpty()||(s.threadId.isNotBlank()&&"automations" in s.capabilities&&!readOnly)||(s.connected&&s.threadId.isNotBlank())
                                // 1. 会话控制
                                if(!readOnly)PopupMenuRow(R.drawable.ic_lucide_sliders_horizontal,"模型与权限"){more=false;if(s.connected)vm.loadRemoteApproval();settings=true}
                                if(showPlan)PopupMenuRow(R.drawable.ic_lucide_list_todo,if(s.nextMode=="plan")"退出计划模式" else "计划模式"){more=false;vm.togglePlan()}
                                if(showGoal)PopupMenuRow(R.drawable.ic_lucide_target,"会话目标"){more=false;executeCommand("goal")}
                                if(showSide)PopupMenuRow(R.drawable.ic_lucide_messages_square,"侧聊"){more=false;vm.sideChat.open(s.threadId,s.model,s.effort,s.permission)}
                                if(showFork)PopupMenuRow(R.drawable.ic_lucide_git_branch,"创建会话分支"){more=false;vm.forkConversation()}
                                if(showPiTree)PopupMenuRow(R.drawable.ic_lucide_git_branch,"会话分支树"){more=false;branchTreeThread=s.threadId}
                                // 2. 协作与进度
                                if(showCollab){
                                    if(showControl)Divider(Modifier.padding(vertical=5.dp,horizontal=8.dp),color=Ink.copy(alpha=0.08f))
                                    if(s.connected&&s.threadId.isNotBlank())PopupMenuRow(R.drawable.ic_lucide_circle_user_round,"分工与往来消息"){more=false;huddleConversationsThread=s.threadId}
                                    if(lazyHistoryEntry)PopupMenuRow(R.drawable.ic_lucide_bot,if(finishedCount>0)"已结束子代理 · $finishedCount" else "已结束子代理"){more=false;vm.openSubagentHistory(s.threadId)}
                                    else if(finishedCount>0)PopupMenuRow(R.drawable.ic_lucide_bot,"子代理 · $finishedCount"){more=false;conversationAgentsOpen=true}
                                    if(chatWorkflows.isNotEmpty())PopupMenuRow(R.drawable.ic_lucide_activity,"本会话工作流"){more=false;conversationWorkflowsOpen=true}
                                    if(s.threadId.isNotBlank()&&"automations" in s.capabilities&&!readOnly)PopupMenuRow(R.drawable.ic_lucide_clock_3,"本会话定时任务"){more=false;openAutomationSheet(s.threadId)}
                                }
                                // 3. 工作区与记录
                                Divider(Modifier.padding(vertical=5.dp,horizontal=8.dp),color=Ink.copy(alpha=0.08f))
                                if(s.connected&&"files" in s.capabilities&&!readOnly)PopupMenuRow(R.drawable.ic_lucide_folder,"工作区文件"){more=false;vm.files();workPanel="文件"}
                                if(s.connected&&s.projectId.isNotBlank()&&!readOnly&&s.capabilities.any{it in listOf("diff","terminal-pty")})PopupMenuRow(R.drawable.ic_lucide_wrench,"项目工具"){more=false;projectToolsOpen=true}
                                if(showCodex&&"codex-background-terminals" in s.capabilities)PopupMenuRow(R.drawable.ic_lucide_terminal,"后台终端"){more=false;workPanel="后台终端"}
                                if(showCodex&&"codex-review" in s.capabilities&&!s.running)PopupMenuRow(R.drawable.ic_lucide_file_diff,"审阅改动"){more=false;workPanel="审阅改动"}
                                if(showCodex&&"desktop-browser" in s.capabilities)PopupMenuRow(R.drawable.ic_lucide_globe,"电脑浏览器"){more=false;workPanel="电脑浏览器"}
                                if(s.connected&&s.threadId.isNotBlank()&&!readOnly)PopupMenuRow(R.drawable.ic_lucide_file_text,"工作区指令"){more=false;instructionThread=s.threadId;instructionAgent=s.harness;openManagement("session-instructions")}
                                if(!home&&s.connected&&s.threadId.isNotBlank()&&!nativeReadOnlyThreadId(s.threadId)&&"thread-request-records" in s.capabilities)PopupMenuRow(R.drawable.ic_lucide_chart_no_axes_column,"本会话请求记录"){more=false;requestRecordsThreadId=s.threadId;requestRecordsThreadTitle=s.threads.find{it.id==s.threadId}?.title.orEmpty();openManagement("thread-request-records")}
                                PopupMenuRow(R.drawable.ic_lucide_gauge,"上下文与连接"){more=false;sessionTab=if(s.threadId.isBlank())"connection" else "context";connectionOpen=true}
                                // 4. 全局设置
                                Divider(Modifier.padding(vertical=5.dp,horizontal=8.dp),color=Ink.copy(alpha=0.08f))
                                PopupMenuRow(R.drawable.ic_lucide_settings,"设置"){more=false;openManagement("home")}
                            }
                        }
                        LaunchedEffect(conversationAgentsOpen,vm.uiForeground,s.connected){
                            if(conversationAgentsOpen && vm.uiForeground && s.connected)vm.watchHuddleWork()
                        }
                        ModernDropdown(conversationAgentsOpen,{conversationAgentsOpen=false},280.dp,placement=NativePopupPlacement.ADJACENT){
                            Column(Modifier.heightIn(max=360.dp).verticalScroll(rememberScrollState()).padding(6.dp)){
                                finishedAgents.forEach{child->
                                    NativeSidebarAgent(child,agentRows.find{it.id==child.subagent?.parentThreadId},{conversationAgentsOpen=false;vm.openThread(child)},{conversationAgentsOpen=false;vm.closeSubagent(child)},huddle=vm.huddleMemberFor(child.id))
                                }
                            }
                        }
                        ModernDropdown(conversationWorkflowsOpen,{conversationWorkflowsOpen=false},286.dp,placement=NativePopupPlacement.ADJACENT){
                            Column(Modifier.padding(6.dp).testTag("chatWorkflowMenu")){
                                chatWorkflows.forEach{workflow->
                                    NativeChatWorkflowRow(workflow){
                                        conversationWorkflowsOpen=false
                                        openWorkflowViewer(workflow.id,workflow.runId,"")
                                    }
                                }
                            }
                        }
                    }
                }
                },messages={topInset,bottomInset->
                    if(home){Box(Modifier.fillMaxSize().nativeGlassBackdrop().padding(top=topInset,bottom=bottomInset),contentAlignment=Alignment.Center){if(!s.connected&&!s.connecting&&!vm.hasSavedPairing()){
                        Button(onClick={openComputerPage()},modifier=Modifier.heightIn(min=48.dp).testTag("firstPairComputer"),shape=Radius.Button){
                            ModernIcon(R.drawable.ic_lucide_monitor,null,Modifier.size(18.dp))
                            Text("连接第一台电脑",Modifier.padding(start=8.dp))
                        }
                    }else NativeWelcome(s.harness)}} else key(s.harness,s.threadId){NativeMessages(vm,vm.sendScrollRequest,unreadResult,drawer.currentValue==DrawerValue.Closed&&drawer.targetValue==DrawerValue.Closed,bottomInset,topInset){id->openedQuestion=id;dismissedApprovalKey=""}}
                }){
                Column(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars))){
                val visibleWorkflows=chatWorkflows.filter{workflow->
                    nativeChatWorkflowActive(workflow.status)&&
                        !vm.timelineDisclosure(chatWorkflowKey,"workflow-dock",workflow.runId.ifBlank{workflow.id}).value
                }
                NativeChatWorkflowDock(
                    visibleWorkflows,
                    open={openWorkflowViewer(it.id,it.runId,"")},
                    dismiss={vm.timelineDisclosure(chatWorkflowKey,"workflow-dock",it.runId.ifBlank{it.id}).value=true},
                )
                val commands=nativeCommandMatches(s.draft).filter{nativeCommandAvailable(it.name,s.harness,s.backends)}
                Column(Modifier.weight(1f,fill=false).heightIn(max=if(imeVisible)96.dp else 260.dp).verticalScroll(rememberScrollState()).testTag("composerNotices")){
                NativeQueuedDraftRecovery(s.queueDrafts){q->vm.restoreQueued(q);scope.launch{composerFocus.requestFocus()}}
                if(vm.threadToolBusy)Text("正在创建分支…",Modifier.padding(horizontal=16.dp),fontSize=12.sp,color=Muted)
                if(!sidebarIsVisible&&vm.threadToolError.isNotBlank())Row(Modifier.fillMaxWidth().padding(start=16.dp,end=8.dp),verticalAlignment=Alignment.CenterVertically){
                    Text(vm.threadToolError,Modifier.weight(1f),fontSize=12.sp,color=MaterialTheme.colors.error)
                    IconButton(onClick=vm::dismissThreadToolError,modifier=Modifier.size(40.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭提示",Modifier.size(16.dp),Muted)}
                }
                NativeQueueDock(vm,s.queue,s.running){q->vm.restoreQueued(q);scope.launch{composerFocus.requestFocus()}}
                if(readOnly&&s.threadId.startsWith("cloud:"))Text("云端会话 · 自动刷新 · 在桌面继续",Modifier.fillMaxWidth().padding(horizontal=20.dp,vertical=8.dp).testTag("cloudThreadNotice"),fontSize=12.sp,color=Muted)
                if(readOnly&&s.threadId.startsWith("antigravity-"))Text("AGY 桌面会话 · 自动同步 · 在桌面继续",Modifier.fillMaxWidth().padding(horizontal=20.dp,vertical=8.dp),fontSize=12.sp,color=Muted)
                if(readOnly&&!s.threadId.startsWith("cloud:")&&!s.threadId.startsWith("antigravity-"))s.threads.find{it.id==s.threadId}?.let{snapshot->
                    NativeLiquidSurface(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=6.dp).testTag("cloudSnapshotNotice"),shape=Radius.Notice,color=Wash,kind=NativeGlassKind.DOCK){
                        Column(Modifier.padding(12.dp)){
                            Text("云端会话 · 只读快照",fontWeight=FontWeight.Medium,fontSize=14.sp)
                            Text("采集于 ${snapshot.snapshotUpdatedAt} · ${if(snapshot.snapshotStale)"已过期 · " else ""}非实时状态（${nativeSnapshotStatus(snapshot.snapshotStatus)}）",fontSize=12.sp,color=Muted)
                            Text(if(snapshot.snapshotContentKind=="messages")"已导入的消息" else "已导入的会话摘要",fontSize=12.sp,color=Muted)
                        }
                    }
                }
                if(s.submissionNotice.isNotBlank())NativeSubmissionNotice(s.submissionNotice,vm::checkSubmission,vm::dismissSubmissionNotice,vm::clearFailedMessages)
                val activeGoal=currentThread?.goal?.takeUnless{it.status=="complete"}
                var retainedGoal by remember(s.threadId){mutableStateOf<NativeGoal?>(null)}
                SideEffect{if(activeGoal!=null)retainedGoal=activeGoal}
                AnimatedVisibility(activeGoal!=null,
                    enter=expandVertically(expandFrom=Alignment.Bottom,animationSpec=tween(180,easing=ControlEase))+fadeIn(tween(150)),
                    exit=shrinkVertically(shrinkTowards=Alignment.Bottom,animationSpec=tween(180,easing=ControlEase))+fadeOut(tween(150))){
                    (activeGoal?:retainedGoal)?.let{NativeGoalDock(vm,s.threadId,it,onEdit={objective->goalOriginal=objective;goalEditor=objective;goalError=""})}
                }
                val bannerDismissed=remember(s.connected){mutableStateOf(false)}
                androidx.compose.animation.AnimatedVisibility(!s.connected&&!s.connecting&&s.threadId.isNotBlank()&&!bannerDismissed.value,
                    enter=expandVertically(expandFrom=Alignment.Bottom,animationSpec=tween(150,easing=ControlEase))+fadeIn(tween(120)),
                    exit=shrinkVertically(shrinkTowards=Alignment.Bottom,animationSpec=tween(150,easing=ControlEase))+fadeOut(tween(120))){
                    NativeNoticeSurface(AppColor.StatusError,Modifier.fillMaxWidth().padding(horizontal=12.dp).testTag("connectionNotice")){
                        Row(Modifier.fillMaxWidth().padding(start=12.dp,end=4.dp,top=6.dp,bottom=6.dp),verticalAlignment=Alignment.CenterVertically){
                            ModernIcon(R.drawable.ic_lucide_rotate_cw,null,Modifier.size(15.dp),AppColor.StatusError)
                            Text(if(s.error.isNotBlank())s.error else "与电脑的连接已断开",Modifier.weight(1f).padding(horizontal=8.dp),fontSize=12.sp,lineHeight=17.sp,color=Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
                            TextButton(onClick={vm.retryConnect()},enabled=!s.sending){Text("重连",fontSize=12.sp)}
                            IconButton(onClick={bannerDismissed.value=true},modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭提醒",Modifier.size(14.dp))}
                        }
                    }
                }
                s.modelServiceNotice?.let{ModelServiceNoticeBanner(it,vm::dismissModelServiceNotice)}
                }
                if(!readOnly)Box(Modifier.fillMaxWidth()){
                NativeComposerSurface(Modifier.padding(horizontal=12.dp,vertical=8.dp).fillMaxWidth(),kind=if(effectiveGlass.floatingChrome)NativeGlassKind.DOCK else NativeGlassKind.CHROME){
                    val composerIntoView=remember{BringIntoViewRequester()}
                    var composerFocused by remember{mutableStateOf(false)}
                    LaunchedEffect(s.threadId,imeVisible,composerFocused){
                        if(imeVisible&&composerFocused){withFrameNanos{};composerIntoView.bringIntoView()}
                    }
                    Column(Modifier.weight(1f,fill=false).heightIn(max=if(imeVisible)180.dp else 250.dp).testTag("composerBody")){
                    // Reserve the editor before measuring scrollable attachment/status content.
                    Column(Modifier.weight(1f,fill=false).verticalScroll(rememberScrollState()).testTag("composerAttachments")){
                    if(s.threadId.isBlank())NativeWorkspaceControl(selectedWorkspace,s.connected&&!s.sending,{projectMenu=true},Modifier.padding(horizontal=3.dp))
                    if(s.stopping||s.stopError.isNotBlank())Text(if(s.stopping)"正在停止，等待电脑确认…" else s.stopError,Modifier.padding(horizontal=6.dp,vertical=4.dp),fontSize=12.sp,color=if(s.stopping)Muted else MaterialTheme.colors.error)
                    nativeModelSelectionError(s.harness,s.model,s.models).takeIf{it.isNotBlank()}?.let{Text(it,Modifier.padding(horizontal=6.dp,vertical=4.dp).testTag("modelSelectionUnavailable"),fontSize=12.sp,color=MaterialTheme.colors.error)}
                    if(s.uploading)NativeUploadStatus(s.uploadMessage,s.uploadProgress,vm::cancelUpload)
                    if(s.uploadError.isNotBlank())NativeUploadError(s.uploadError,s.uploadRetryAction,vm::dismissUploadError)
                    if(s.nextMode=="plan")Row{
                        if(s.nextMode=="plan")TextButton(onClick={vm.togglePlan()}){Text("计划模式 ×",fontSize=12.sp)}
                    }
                    if(s.images.isNotEmpty())NativeImageGallery(vm,s.images.map{"/api/uploads/images/${it.id}"}){endpoint->vm.removeImage(endpoint.substringAfterLast('/'))}
                    if(s.uploads.isNotEmpty())Row(Modifier.horizontalScroll(rememberScrollState())){s.uploads.forEach{file->Surface(shape=Radius.Card,color=MaterialTheme.colors.surface,modifier=Modifier.padding(4.dp).heightIn(min=44.dp).clickable(enabled=!s.fileBusy){vm.openUpload(file)}){Row(verticalAlignment=Alignment.CenterVertically){ModernIcon(if(file.mime.startsWith("video/"))R.drawable.ic_lucide_video else R.drawable.ic_lucide_file_text,null,Modifier.padding(start=9.dp).size(18.dp));Text(file.name,Modifier.widthIn(max=170.dp).padding(8.dp),maxLines=1,overflow=TextOverflow.Ellipsis,fontSize=13.sp);IconButton(onClick={vm.removeUpload(file.id)},modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"移除文件",Modifier.size(16.dp))}}}}}
                    val backendNotice=if(s.backends.isEmpty()&&s.modelsFallback)"" else nativeBackendReason(s.harness,s.models,s.backends)
                    val shownBackendNotice=if(s.harness=="agy-desktop"&&nativeBackendCanStart(s.harness,s.backends)&&!nativeBackendAvailable(s.harness,s.models,s.backends))"Antigravity 未启动，发送时将自动启动" else backendNotice
                    if(shownBackendNotice.isNotBlank())NativeBackendNotice(shownBackendNotice,Modifier.padding(horizontal=12.dp,vertical=4.dp).testTag("backend-availability-notice"))
                    }
                    // Pi extension state lives beside the composer, never in the timeline:
                    // statuses first, then widgets the extension placed above the input.
                    NativeExtStatePanel(s.extUi,below=false,modifier=Modifier.testTag("extStateAbove"))
                    NativeComposerTextField(
                        s.draft,vm::draft,if(s.running)"输入下一条消息，发送后排队" else "描述任务…",
                        maxLines=if(imeVisible)4 else 6,
                        modifier=Modifier.fillMaxWidth().padding(start=12.dp,end=12.dp,top=10.dp,bottom=6.dp).testTag("composer").semantics{contentDescription="消息输入框"}.focusProperties{canFocus=!openingDrawer&&drawer.currentValue==DrawerValue.Closed&&drawer.targetValue==DrawerValue.Closed}.focusRequester(composerFocus).onFocusChanged{composerFocused=it.isFocused}.bringIntoViewRequester(composerIntoView).heightIn(min=26.dp,max=if(imeVisible)80.dp else 120.dp),
                    )
                    NativeExtStatePanel(s.extUi,below=true,modifier=Modifier.testTag("extStateBelow"))
                    }
                    Row(Modifier.fillMaxWidth().heightIn(min=48.dp).testTag("composerActions"),verticalAlignment=Alignment.CenterVertically){
                        Box{
                            ChromeButton(R.drawable.ic_lucide_plus,"添加附件",{val now=android.os.SystemClock.uptimeMillis();if(attachmentOpen){attachmentOpen=false;attachmentDismissedAt=now}else if(now-attachmentDismissedAt>300)attachmentOpen=true})
                            ModernDropdown(attachmentOpen,{attachmentOpen=false;attachmentDismissedAt=android.os.SystemClock.uptimeMillis()},220.dp){
                                Column(Modifier.padding(6.dp)){
                                    PopupMenuRow(R.drawable.ic_lucide_camera,"拍照"){attachmentOpen=false;if(supportsCameraImage())takePhoto()}
                                    PopupMenuRow(R.drawable.ic_lucide_images,"图片与视频"){attachmentOpen=false;chooseAttachment(NativePickKind.MEDIA)}
                                    PopupMenuRow(R.drawable.ic_lucide_folder_open,"文件"){attachmentOpen=false;chooseAttachment(NativePickKind.FILES)}
                                }
                            }
                        }
                        val hasInput=s.draft.isNotBlank()||s.images.isNotEmpty()||s.uploads.isNotEmpty()
                        val model=remember(s.models,s.model){s.models.find{it.id==s.model}}
                        Spacer(Modifier.weight(1f))
                        Box{
                            Row(Modifier.widthIn(max=184.dp).heightIn(min=48.dp).clip(Radius.Button).clickable{showModelList=false;modelMenu=true;vm.refreshBackends(force=true,serverRefresh=false);if(!s.fastBusy)vm.loadFast(force=true)}.padding(horizontal=10.dp),verticalAlignment=Alignment.CenterVertically){
                                if(s.harness=="codex"&&(s.fastMode?:s.sessionFast)==true)ModernIcon(R.drawable.ic_lucide_zap,"Fast 已开启",Modifier.padding(end=4.dp).size(14.dp),Accent)
                                val showEffort=s.effort.isNotBlank()&&model?.efforts?.contains(s.effort)==true
                                val effortBadge=showEffort&&!isDshEcnuReasoningModel(model)
                                val compactModel=remember(model){model?.let(::nativeCompactModelLabel)}
                                val chipLine=20.dp
                                Box(Modifier.height(chipLine),contentAlignment=Alignment.Center){compactModel?.let{label->NativeModelBrandMark(label,18.dp,Ink,Modifier.padding(end=4.dp))}}
                                Box(Modifier.weight(1f,false).height(chipLine),contentAlignment=Alignment.CenterStart){
                                    Text((compactModel?.text?:"选择模型")+(if(showEffort&&!effortBadge)" · "+modelEffortName(model,s.effort) else ""),fontSize=13.sp,lineHeight=16.sp,style=TextStyle(platformStyle=PlatformTextStyle(includeFontPadding=false)),color=Ink,maxLines=1,overflow=TextOverflow.Ellipsis)
                                }
                                if(effortBadge)Box(Modifier.height(chipLine),contentAlignment=Alignment.Center){NativeEffortBadge(model,s.effort,Modifier.padding(start=5.dp))}
                            }
                            LaunchedEffect(modelMenu,s.model,s.connected){if(modelMenu&&s.connected)vm.loadModelEfforts()}
                            ModernDropdown(modelMenu,{modelMenu=false;showModelList=false},280.dp,scrollable=false){
                                if(s.backendStatusError.isNotBlank()){
                                    Text(s.backendStatusError,Modifier.padding(horizontal=12.dp,vertical=8.dp),fontSize=12.sp,color=MaterialTheme.colors.error)
                                    TextButton(onClick={vm.refreshBackends(force=true)},enabled=!s.backendStatusLoading){Text("重新读取模型")}
                                }
                                NativeModelControls(
                                    // AGY picker shows only the session's own channel: an
                                    // existing thread never crosses desktop/CLI here.
                                    models=s.models.map{model->if(model.id==s.model&&!model.available)model.copy(available=true,unavailableReason="") else model}.filter{(it.available||s.harness=="agy-desktop"&&nativeBackendCanStart(s.harness,s.backends))&&nativeModelBelongsToHarness(it,s.harness,if(s.threadId.isBlank())"" else s.model)&&nativeModelVisibleInPicker(it.id,s.model,vm::modelHidden)},model=model,effort=s.effort,
                                    fast=s.fastMode?:s.sessionFast,showFast=s.harness=="codex",fastEnabled=s.connected&&!s.fastBusy,
                                    showModels=showModelList,onShowModels={showModelList=it},
                                    onModel={vm.chooseModel(it);showModelList=false},onEffort=vm::effort,onFast=vm::toggleFast,
                                    onSettings={modelMenu=false;vm.loadRemoteApproval();settings=true},
                                    effortLoading=s.modelEffortLoading,effortError=s.modelEffortError,onReloadEfforts={vm.loadModelEfforts(true)},
                                    recentIds=vm.recentModelIds()
                                )
                            }
                        }
                        val stop=!hasInput&&(s.running||s.harness!="codex"&&remember(vm){derivedStateOf{nativeStuckRunning(vm.state.events)}}.value)
                        // A running turn always queues the draft; steering is an explicit queue action.
                        val delivery=nativeComposerDelivery(s.running)
                        val composerGate=nativeComposerGate(s.connected,s.sending,s.uploading,s.stopping,hasInput,stop){
                            nativeModelSelectionError(s.harness,s.model,s.models).isBlank()
                        }
                        val enabled=composerGate.enabled
                        RecordNativeComposerState(composerGate,vm.uiForeground)
                        val action=when {s.stopping->ComposerAction.Progress;stop->ComposerAction.Stop;s.sending||s.uploading->ComposerAction.Progress;else->ComposerAction.Send}
                        NativeComposerAction(action,if(s.stopping)"正在停止任务" else if(stop)"停止任务" else delivery.label,enabled,
                            {
                                if(stop)vm.stop() else{
                                    haptics.virtualKey()
                                    val command=nativeExactCommand(s.draft)?.takeIf{nativeCommandAvailable(it.name,s.harness,s.backends)}
                                    if(command!=null)executeCommand(command.name,true) else vm.send()
                                }
                            },Modifier.padding(start=4.dp))
                    }
                }}
                NativeSlashCommandPopup(commands){executeCommand(it,true)}
                }
                Spacer(Modifier.height(2.dp))
                }
            }
            if(splitSide&&sideController!=null)key(sideController){NativeManagementPage("侧聊","",vm::returnFromSideChat,modifier=Modifier.width(360.dp).fillMaxHeight(),actions={NativeSideChatMenu(sideController)}){
                NativeSideChatContent(sideController,Modifier.weight(1f).padding(top=LocalNativeManagementTopInset.current),vm,s.models)
            }
            }
            }
            if(sideVisible&&!splitSide&&sideController!=null)key(sideController){Sheet("侧聊",vm::returnFromSideChat,stableHeight=true,bodyScrollState=null,contentHorizontalPadding=16.dp,
                titleContent={NativeSideChatTitle(sideController)},
                bodyPadding=PaddingValues(0.dp)){NativeSideChatContent(sideController,Modifier.weight(1f),vm,s.models)}}
        }
        if(commandPanel.isNotEmpty())Sheet(when(commandPanel){"help"->"命令";"goal"->"会话目标";"pin"->"置顶会话";else->"会话状态"},{commandPanel=""},inPlace=commandPanel=="goal",dismissEnabled=!goalCommandSaving){
            when(commandPanel){
                "help"->nativeCommands.filter{nativeCommandAvailable(it.name,s.harness,s.backends)}.forEach{command->NativeCommandRow(command)}
                "pin"->Text("发送第一条消息建立会话后，即可置顶。",color=Muted)
                "goal"->{
                    if(s.threadId.isBlank())Text(if(s.harness=="codex")"新会话可在输入框直接使用 /goal 目标内容 创建目标。" else "请先建立会话，再设置目标。",color=Muted)
                    else {
                        NativeGoalEditContent(commandGoal,{if(!goalCommandSaving){commandGoal=it;goalCommandError=""}},goalCommandSaving,vm.goalWorkBusy(s.threadId),goalCommandError,"希望持续完成的目标","保存目标",original=commandGoalOriginal){
                            if(!goalCommandSaving){goalCommandSaving=true;goalCommandError="";vm.updateGoal(s.threadId,objective=commandGoal.trim(),expectedObjective=commandGoalOriginal.takeIf{it.isNotBlank()},onSaved={goalCommandSaving=false;commandPanel=""},onFailed={goalCommandSaving=false;goalCommandError=it})}
                        }
                        if(s.threads.any{it.id==s.threadId&&it.goal!=null})TextButton(onClick={vm.updateGoal(s.threadId,status="complete");commandPanel=""},enabled=s.connected&&!goalCommandSaving&&!vm.goalWorkBusy(s.threadId)){Text("结束目标")}
                    }
                }

            }
        }
        NativeSettingsNavigation(managementPage){page->
            val back={openManagement("home")}
            val automationInitialTab=when(page){"workflows"->"workflows";"automations"->"scheduled";else->automationTab}
            when(page){
                "home"->NativeSettingsHome(s.connected,s.capabilities,{managementPage=""},::openManagement,
                    vm.appUpdates.state.release?.takeIf{it.code>vm.appUpdates.currentCode}?.version.orEmpty())
                "accounts"->NativeAccountsRoute(vm,back)
                "all-quotas"->NativeAllQuotas(vm,back,{openManagement("quota-warmup")}){source->quotaUsageSource=source;openManagement("quota-usage")}
                "quota-usage"->NativeStatisticsManagement(vm,{openManagement("all-quotas")},initialSource=quotaUsageSource)
                "agents"->NativeAgentManagement(vm,back)
                "extensions"->NativeExtensionsManagement(vm,back)
                "diagnostics"->NativeDiagnosticsManagement(vm,back)
                "sessions"->NativeSessionManagement(vm,back){openManagement("archives")}
                "subagent-retention"->NativeSubagentRetentionPage(vm,back)
                "channels"->NativeChannelManagement(vm,back)
                "huddle"->NativeHuddleSettingsPage(vm,back)
                "agent-instructions"->NativeAgentInstructions(vm,s.harness,""){openManagement("home")}
                "session-instructions"->NativeAgentInstructions(vm,instructionAgent,instructionThread){managementPage=""}
                "statistics"->NativeStatisticsManagement(vm,back)
                "thread-request-records"->NativeRequestRecords(vm,{managementPage=""},tabs={},threadId=requestRecordsThreadId,threadTitle=requestRecordsThreadTitle)
                "archives"->{
                    val active=LocalManagementPageActive.current
                    LaunchedEffect(s.connected,s.harness,active){if(s.connected&&active)vm.loadArchivedThreads()}
                    NativeArchivedThreads(vm.archivedThreads,vm.archivedThreadsLoading,vm.archivedThreadsError,s.connected,
                        vm::loadArchivedThreads,vm::restoreArchivedThread,vm::archiveClosedThread,vm.archivedThreadsBusy,vm.archivedThreadsMessage){openManagement("sessions")}
                }
                "quota"->if("local-console-management" in s.capabilities)LocalConsoleRoute(vm,back){NativeUsage(vm){openManagement("all-quotas")}} else NativeManagementPage("用量与额度","",back){Column(Modifier.weight(1f).clipToBounds().nativeManagementScroll(rememberScrollState()).padding(16.dp)){NativeUsage(vm){openManagement("all-quotas")}}}
                "automation","automations","workflows"->NativeAutomationPage(vm,{openManagement("")},automationInitialTab,{automationTab=it},workflowStudioTarget,workflowStudioRunTarget,
                    onOpenStudioWorkflow=if(NATIVE_THREAD_ACTIVITY_CAPABILITY in s.capabilities)({id:String->openWorkflowViewer(id,"","workflows")}) else null,
                    onOpenThread=::openWorkflowChat)
                "dot"->NativeDot(vm,workflowDotTarget,workflowDotProject,
                    onBack={openManagement(workflowDotBack)},onOpenWorkflow={id->openWorkflowViewer(id,"","dot")},onOpenThread=::openWorkflowChat)
                "workflow-view"->NativeWorkflowViewer(vm,workflowStudioTarget,workflowStudioRunTarget,
                    onBack={
                        if(workflowViewerBack=="workflows"){workflowStudioTarget="";workflowStudioRunTarget=""}
                        openManagement(workflowViewerBack)
                    },onDot={project->workflowDotTarget=workflowStudioTarget;workflowDotProject=project;workflowDotBack="workflow-view";openManagement("dot")},
                    onRunStarted={runId->workflowStudioRunTarget=runId},onOpenThread=::openWorkflowChat)
                "quota-warmup"->NativeQuotaWarmupPage(vm){openManagement("all-quotas")}
                "console"->LocalConsoleRoute(vm,back)
                "remote-desktop"->NativeRemoteDesktop(vm){
                    managementPage=""
                    if(remoteDesktopBackToComputer){remoteDesktopBackToComputer=false;openComputerPage()}
                }
                "app-update"->NativeAppUpdatePage(vm.appUpdates,back)
                "harness-visibility"->NativeHarnessVisibilityPage(vm.hiddenHarnesses,vm::setHarnessVisible){openManagement("appearance")}
                "appearance"->NativeAppearancePage(appearance,themeStore.state,
                    onAppearance=::changeAppearance,onTheme=themeStore::select,onSidebar={openManagement("harness-visibility")},
                    onImport={themePicker.launch(arrayOf("application/json","text/plain","application/octet-stream"))},
                    onExport={themeToExport=themeDefinition;themeExporter.launch(themeDefinition.id.removePrefix("custom:")+".json")},
                    onRemove={scope.launch{themeStore.removeSelected()}},onBack=back)
                "storage"->NativeManagementPage("存储与缓存","",back){
                    LaunchedEffect(vm,s.connected,s.address){vm.refreshStorage();vm.refreshUploadStorage()}
                    NativeSettingsBody {
                        key(s.address,s.certificateSha256){NativeStorageContent(vm.storageState.copy(busy=vm.storageState.busy||s.fileBusy),vm::setCacheLimit,vm::clearStorage,
                            vm.uploadStorageState.copy(busy=vm.uploadStorageState.busy||s.uploading),{vm.refreshUploadStorage()},{vm.refreshUploadStorage(it)})}
                    }
                }
            }
        }
        val closing=vm.subagentClose
        if(closing.thread!=null)NativeAlertDialog(onDismissRequest=vm::dismissSubagentClose,
            title={Text(if(closing.confirmStop)"停止并关闭子代理" else "关闭子代理")},
            text={Column(verticalArrangement=Arrangement.spacedBy(10.dp)){
                Text(nativeSubagentPrimaryTitle(closing.thread))
                if(closing.confirmStop)Text("该子代理仍在运行。停止后从列表移除，会话历史保留。")
                if(closing.busy){CircularProgressIndicator(Modifier.size(24.dp),strokeWidth=2.dp);Text(closing.message)}
                if(closing.error.isNotBlank())Text(closing.error,color=MaterialTheme.colors.error)
            }},
            confirmButton={if(closing.confirmStop)TextButton(onClick={vm.completeSubagentClose(true)}){Text("停止该子代理并关闭")}
                else if(closing.error.isNotBlank())TextButton(onClick={vm.closeSubagent(closing.thread)}){Text("重试")}},
            dismissButton={if(!closing.busy)TextButton(onClick=vm::dismissSubagentClose){Text("取消")}})
        NativeSubagentHistoryDialog(vm,agentRows)
        if(projectMenu)NativeWorkspacePicker((s.sidebarProjects+s.projects).distinctBy{nativePath(it.path)},selectedWorkspace?.path.orEmpty(),s.moreProjects,s.loadingSidebar,
            {projectMenu=false},{project->projectMenu=false;vm.selectNewProject(project)},
            {projectMenu=false;existingProjectPath="";addProjectOpen=true},
            {projectMenu=false;newProjectPath="";createProjectOpen=true},vm::loadMoreProjects)
        if(addProjectOpen)CompactForm("添加已有工作区",{addProjectOpen=false}){
            Entry(existingProjectPath,{existingProjectPath=it},"电脑上的现有文件夹完整路径",modifier=Modifier.fillMaxWidth())
            Button(onClick={vm.addExistingProject(existingProjectPath){addProjectOpen=false;existingProjectPath=""}},enabled=existingProjectPath.isNotBlank()&&!vm.currentWorkBusy(),modifier=Modifier.fillMaxWidth().padding(top=12.dp)){Text(if(vm.currentWorkBusy())"正在添加…" else "添加并选择")}
            if(s.error.isNotBlank())Text(s.error,color=MaterialTheme.colors.error,fontSize=12.sp)
        }
        if(createProjectOpen)CompactForm("新建空工作区",{createProjectOpen=false}){
            Box{TextButton(onClick={parentMenu=true}){Text("选择父目录")};ModernDropdown(parentMenu,{parentMenu=false},280.dp){Column(Modifier.heightIn(max=260.dp).verticalScroll(rememberScrollState())){(s.sidebarProjects+s.projects).map{it.path.replace('\\','/').substringBeforeLast('/')}.distinct().filter{it.isNotBlank()}.forEach{p->PopupMenuRow(R.drawable.ic_lucide_folder,p){newProjectPath=p;parentMenu=false}}}}}
            Entry(newProjectPath,{newProjectPath=it},"父目录，也可手动输入",modifier=Modifier.fillMaxWidth())
            Entry(newProjectName,{newProjectName=it},"工作区名称",modifier=Modifier.fillMaxWidth().padding(top=10.dp))
            val validName=newProjectName.trim().let{it.isNotBlank()&&it!="."&&it!=".."&&it.none{c->c in "\\/:*?\"<>|"}}
            Button(onClick={vm.createNewProject(newProjectPath.trimEnd('/','\\')+"/"+newProjectName.trim()){createProjectOpen=false;newProjectName=""}},enabled=newProjectPath.isNotBlank()&&validName&&!vm.currentWorkBusy(),modifier=Modifier.fillMaxWidth().padding(top=12.dp)){Text(if(vm.currentWorkBusy())"正在创建…" else "创建并选择")}
            if(s.error.isNotBlank())Text(s.error,color=MaterialTheme.colors.error,fontSize=12.sp)
        }
        if(projectToolsOpen)Sheet("项目工具",{projectToolsOpen=false}){
            if(s.connected&&s.projectId.isNotBlank()&&!readOnly){
                if("diff" in s.capabilities)ActionRow(R.drawable.ic_lucide_file_diff,"查看改动"){projectToolsOpen=false;vm.diff();workPanel="改动"}
                if("terminal-pty" in s.capabilities)ActionRow(R.drawable.ic_lucide_terminal,"项目终端"){projectToolsOpen=false;vm.openTerminal();workPanel="终端"}
            }else Text("连接电脑并选择项目后使用",fontSize=14.sp,color=Muted)
        }
        selectedThread?.let{thread->
            var name by remember(thread.id){mutableStateOf(thread.title)}
            CompactForm("重命名会话",{selectedThread=null}){
                Entry(name,{name=it},"会话名称",modifier=Modifier.fillMaxWidth())
                Button(onClick={vm.renameThread(thread,name);selectedThread=null},enabled=name.isNotBlank()&&!vm.currentWorkBusy(),modifier=Modifier.fillMaxWidth().padding(top=12.dp)){Text("保存")}
            }
        }
        movingThread?.let{thread->Sheet("移动到项目或分区",{movingThread=null}){
            Text(nativeDisplayThreadTitle(thread.title,"会话"),fontSize=13.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis,modifier=Modifier.padding(bottom=8.dp))
            Text("项目",fontSize=12.sp,color=Muted,modifier=Modifier.padding(vertical=6.dp))
            (s.sidebarProjects+s.projects).distinctBy{nativePath(it.path)}.forEach{project->
                ActionRow(R.drawable.ic_lucide_folder,project.name+if(nativePath(project.path)==nativePath(thread.projectPath))" · 当前项目" else ""){
                    vm.moveThreadToProject(thread,project);movingThread=null
                }
            }
            if(s.sidebarProjects.isEmpty()&&s.projects.isEmpty())Text("尚未添加项目，请先新建工作区。",fontSize=14.sp,color=Muted)
            if(s.moreProjects)TextButton(onClick=vm::loadMoreProjects,enabled=!s.loadingSidebar){Text("加载更多项目")}
            Divider(Modifier.padding(vertical=8.dp),color=GlassEdge)
            Text("分区",fontSize=12.sp,color=Muted,modifier=Modifier.padding(vertical=6.dp))
            ActionRow(R.drawable.ic_lucide_list_todo,"不分区"){vm.moveThreadToSection(thread,null);movingThread=null}
            vm.threadSections.forEach{section->ActionRow(R.drawable.ic_lucide_list_todo,section.name){vm.moveThreadToSection(thread,section.id);movingThread=null}}
        }}
        LaunchedEffect(s.threadId,s.connected,s.harness){vm.loadFast()}
        LaunchedEffect(harnessOpen,s.connected){if(harnessOpen&&s.connected)vm.refreshBackends()}
        if(networkOpen)Sheet("Clash 节点",{networkOpen=false},stableHeight=true){NativeNetworkPanel(vm.networkState,s.connected,{vm.loadNetwork()},vm::loadNetwork,vm::selectNetworkNode,vm::testNetworkNode)}
        LaunchedEffect(s.threadId,s.connected,s.harness,s.running){if(s.connected&&s.threadId.isNotBlank()&&(!s.running||s.usage==null))vm.loadUsage(changed=!s.running)}
        LaunchedEffect(connectionReady,s.connected,s.harness){if(connectionReady&&connectionOpen&&s.connected){
            if(s.harness=="codex")vm.refreshCodex() else vm.refreshBackends()
            if(s.threadId.isNotBlank()&&!s.usageLoading)vm.loadUsage()
        }}
        LaunchedEffect(s.connected,s.address,s.capabilities){if(s.connected&&"capacity-auto-retry" in s.capabilities){vm.loadCapacityRetry();vm.loadRemoteApproval()}}
        if(quotaOpen)Sheet("账号额度",{quotaOpen=false},stableHeight=true,onEntered={vm.loadUsage()}){NativeUsage(vm){quotaOpen=false;openManagement("all-quotas")}}
        automationSheetThread?.let{threadId->key(threadId){NativeAutomationsSheet(vm,threadId){automationSheetThread=null}}}
        branchTreeThread?.let{threadId->key(threadId){NativeBranchTreeSheet(vm,threadId){branchTreeThread=null}}}
        huddleConversationsThread?.let{threadId->key(threadId){NativeHuddleConversationsSheet(vm,threadId){huddleConversationsThread=null}}}
        if(connectionOpen)Sheet(if(s.threadId.isBlank())"连接状态" else "会话状态",{connectionOpen=false},stableHeight=true,onEntered={connectionReady=true}){
            if(s.threadId.isNotBlank()){
                DashboardTabs(listOf("connection" to "连接","context" to "上下文"),sessionTab,{sessionTab=it},Modifier.testTag("sessionTabs"))
                Spacer(Modifier.height(16.dp))
            }
            if(s.threadId.isNotBlank()&&sessionTab=="context"){
                // AGY 桌面会话在面板打开期间轻量刷新上下文；不动账号额度与累计用量。
                LaunchedEffect(connectionOpen,sessionTab,s.threadId,s.connected,s.harness,s.running,vm.uiForeground){
                    if(!(connectionOpen&&sessionTab=="context"&&s.connected&&s.harness=="agy-desktop"&&s.threadId.isNotBlank()&&vm.uiForeground))return@LaunchedEffect
                    while(true){vm.refreshAgySessionContext();delay(8000)}
                }
                LaunchedEffect(connectionOpen,sessionTab,s.threadId,s.connected,vm.uiForeground){
                    if(connectionOpen&&sessionTab=="context"&&s.connected&&s.threadId.isNotBlank()&&vm.uiForeground)vm.watchHuddleWork()
                }
                val ctxThread=s.threads.find{it.id==s.threadId}?:s.projectThreads.values.firstNotNullOfOrNull{p->p.rows.find{it.id==s.threadId}}
                val ctxWorkspace=ctxThread?.projectPath.orEmpty().ifBlank{vm.huddleMemberFor(s.threadId)?.workspace.orEmpty()}
                NativeHuddleWorkspaceStatusCard(vm,s.threadId,ctxWorkspace,{targetId->connectionOpen=false;vm.openThreadById(targetId)},Modifier.padding(bottom=12.dp))
                NativeAutoContinueSection(vm,vm.state)
                Spacer(Modifier.height(12.dp))
                NativeSessionOverview(vm.state,s.connected&&!s.running&&!vm.currentWorkBusy(),vm::compactContext)
                Spacer(Modifier.height(12.dp))
            }
            if(s.threadId.isBlank()||sessionTab=="connection")NativeLiquidSurface(shape=Radius.Section,color=Wash,kind=NativeGlassKind.INSET,modifier=Modifier.fillMaxWidth().testTag("sessionConnectionSection")){
            Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
            if(s.threadId.isBlank())s.contextCapacity()?.let{Text("上下文上限  ${nativeContextCount(it)} Token",fontSize=14.sp,color=Ink)}
            Text("电脑连接",fontSize=15.sp,fontWeight=FontWeight.Medium)
            Text(if(s.connected)"网关在线 · ${if(s.activeAddress==s.publicUrl)"公网" else "内网"}" else if(s.connecting)"正在连接${if(s.activeAddress==s.publicUrl&&s.publicUrl.isNotBlank())"公网" else "内网"}网关" else "网关未连接",fontSize=14.sp,color=Ink)
            if(s.connected&&"remote-desktop" in s.capabilities)Button(onClick={openComputerRemoteDesktop()},modifier=Modifier.fillMaxWidth().height(48.dp).testTag("sessionRemoteDesktop")){Text("远程桌面")}
            TextButton(onClick={connectionOpen=false;openComputerPage(settingsInitially=true)}){Text("连接设置")}
            if(s.connected&&s.harness=="codex"){
                Text(when{ s.codexStarting->"正在启动 Codex…";s.codexStatusLoading->"正在检查 Codex…";s.codexStatusError.isNotBlank()->s.codexStatusError;s.codexReady->"Codex 已连接";else->"Codex 未连接，待发消息已保留"},fontSize=14.sp,color=if(s.codexStatusError.isNotBlank())MaterialTheme.colors.error else Muted,modifier=Modifier.testTag("codexConnectionStatus"))
                if(s.codexStatusError.isNotBlank())TextButton(onClick={vm.refreshCodex()},enabled=!s.codexStarting&&!s.codexStatusLoading){Text("重新检查")}
                TextButton(onClick={vm.startDesktopCodex()},enabled=!s.codexStarting){Text(if(s.codexStarting)"正在启动 Codex…" else if(s.codexReady)"刷新 Codex 连接" else "远程启动 Codex")}
                if("shared-backend-restart" in s.capabilities){
                    TextButton(onClick={vm.sharedBackendRestart()},enabled=!s.backendRestart.busy&&!s.codexStarting,modifier=Modifier.testTag("sharedBackendRestart")){Text(if(s.backendRestart.busy)"正在检查…" else "重启 Codex")}
                    if(s.backendRestart.error.isNotBlank())Text(s.backendRestart.error,color=MaterialTheme.colors.error,fontSize=12.sp)
                    if(s.backendRestart.done)Text("共享后端已重启",color=Muted,fontSize=12.sp)
                }
            }
            if(s.connected&&s.harness!="codex"){
                val ready=nativeBackendAvailable(s.harness,s.models,s.backends)
                val canStart=s.harness=="agy-desktop"&&!ready&&nativeBackendCanStart(s.harness,s.backends)
                Text(when{
                    s.agyDesktopStarting->"正在启动 Antigravity…"
                    canStart->"Antigravity 未启动，发送时将自动启动"
                    s.backendStatusLoading->"正在检查 ${nativeAgentName(s.harness)}…"
                    s.backendStatusError.isNotBlank()->s.backendStatusError
                    ready->"${nativeAgentName(s.harness)} 已就绪"
                    else->"${nativeAgentName(s.harness)} 不可用"
                },fontSize=14.sp,color=if(s.backendStatusError.isNotBlank()&&!canStart)MaterialTheme.colors.error else Muted,modifier=Modifier.testTag("harnessConnectionStatus"))
                if(!ready&&!canStart&&!s.agyDesktopStarting)NativeBackendNotice(nativeBackendReason(s.harness,s.models,s.backends))
                if(canStart&&!s.agyDesktopStarting)TextButton(onClick={vm.startAgyDesktop()},modifier=Modifier.testTag("agyDesktopStart")){Text("启动 Antigravity")}
                if(s.agyDesktopStartError.isNotBlank())Text(s.agyDesktopStartError,color=MaterialTheme.colors.error,fontSize=12.sp)
                if(!canStart&&!s.agyDesktopStarting)TextButton(onClick={vm.refreshBackends(force=true)},enabled=!s.backendStatusLoading){Text("重新检查 ${nativeAgentName(s.harness)}")}
            }
            if(s.error.isNotBlank())Text(s.error,fontSize=12.sp,color=MaterialTheme.colors.error)
            if("capacity-auto-retry" in s.capabilities){
                Divider(Modifier.padding(vertical=8.dp),color=Muted.copy(alpha=.12f))
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    Column(Modifier.weight(1f).padding(end=12.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                        Text("模型繁忙自动重试",fontSize=14.sp,fontWeight=FontWeight.Medium)
                        Text("持续等待容量恢复，可随时停止",fontSize=11.sp,color=Muted)
                    }
                    DashboardSwitch(s.capacityAutoRetry,vm::setCapacityAutoRetry,enabled=s.connected&&!s.capacityRetryBusy,modifier=Modifier.testTag("capacityAutoRetry"))
                }
                if(s.capacityRetryError.isNotBlank())Text(s.capacityRetryError,color=MaterialTheme.colors.error,fontSize=12.sp)
            }
            NativeConnectionRoutes(s.route,s.connecting,s.publicUrl.isNotBlank()&&s.remotePassword.isNotBlank(),vm::connectRoute)
            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){
                TextButton(onClick={connectionOpen=false;networkOpen=true;vm.loadNetwork("openai")},enabled=s.connected){Text("OpenAI 节点")}
                TextButton(onClick={connectionOpen=false;networkOpen=true;vm.loadNetwork("google")},enabled=s.connected){Text("Google 节点")}
            }
            PublicConnectionTest(vm,s.publicUrl,s.remotePassword,connect={connectionOpen=false;openComputerPage()})
            if(s.error.isNotBlank())TextButton(onClick={vm.error("")}){Text("清除提示")}
            }}
        }

        if(s.connected&&s.backendRestart.planId.isNotBlank())CompactForm("重启 Codex",vm::dismissBackendRestart){
            Text(if(!s.backendRestart.canRestart)"仍有 ${s.backendRestart.blockingCount} 个会话正在运行或状态异常，结束后再重试。" else if(s.backendRestart.desktopRunning)"将重启桌面端与共享 CLI，完成后恢复桌面窗口。会话记录保留，连接会短暂断开。" else "将重启共享 CLI。桌面端当前未运行，重启后保持关闭。会话记录保留，连接会短暂断开。",fontSize=14.sp,color=Muted)
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.End){
                TextButton(onClick=vm::dismissBackendRestart,enabled=!s.backendRestart.busy){Text("取消")}
                Button(onClick={vm.sharedBackendRestart(confirm=true)},enabled=s.backendRestart.canRestart&&!s.backendRestart.busy,modifier=Modifier.testTag("confirmSharedBackendRestart")){Text(if(s.backendRestart.busy)"正在重启…" else "重启")}
            }
        }
        val openTaskNotice:(TaskNotification)->Unit={notice->
            vm.dismissTaskNotice(notice.key)
            if(notice.questionId.isNotBlank()){
                dismissedApprovalKey="";managementPage="";settings=false;workPanel=""
                connectionOpen=false;quotaOpen=false;harnessOpen=false;networkOpen=false;pairing=false
                vm.closeAutomations();scope.launch{drawer.close()}
            }
            vm.openNotificationThread(notice.threadId)
        }
        val taskNoticeOverlay:@Composable ()->Unit={NativeTaskNotice(s.taskNotice,vm::dismissTaskNotice,openTaskNotice)}
        if(s.markdown==null&&s.pdf==null&&s.openedImage==null)taskNoticeOverlay()
        s.editingMessage?.takeIf{it.threadId==s.threadId}?.let{event->Sheet("编辑消息",vm::cancelMessageEdit,inPlace=true){
            if(s.error.isNotBlank())Text(s.error,color=MaterialTheme.colors.error,fontSize=13.sp)
            else Text("保存后替换最后一条消息并重新回复",color=Muted,fontSize=13.sp)
            Entry(s.messageEditText,vm::messageEditText,"消息内容",Modifier.fillMaxWidth().heightIn(max=240.dp).verticalScroll(rememberScrollState()).testTag("messageEditText"))
            if(s.messageEditImages.isNotEmpty())NativeImageGallery(vm,s.messageEditImages.map{"/api/uploads/images/${it.id}"}){endpoint->vm.removeImage(endpoint.substringAfterLast('/'))}
            (s.messageEditUploads.map{it.id to it.name}+s.messageEditAttachments.map{it.path to it.name}).forEach{(id,name)->
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    ModernIcon(R.drawable.ic_lucide_file_text,null,Modifier.size(18.dp))
                    Text(name,Modifier.weight(1f).padding(horizontal=10.dp),fontSize=13.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                    IconButton(onClick={if(s.messageEditUploads.any{it.id==id})vm.removeUpload(id)else vm.removeMessageEditAttachment(id)},enabled=!s.uploading){ModernIcon(R.drawable.ic_lucide_x,"移除附件",Modifier.size(18.dp))}
                }
            }
            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){
                ChromeButton(R.drawable.ic_lucide_images,"添加照片",{chooseAttachment(NativePickKind.MEDIA)},enabled=!s.uploading)
                ChromeButton(R.drawable.ic_lucide_file_text,"添加文件",{chooseAttachment(NativePickKind.FILES)},enabled=!s.uploading)
                ChromeButton(R.drawable.ic_lucide_camera,"拍照",{if(supportsCameraImage())takePhoto()},enabled=!s.uploading)
            }
            if(s.uploading)Text(s.uploadMessage,color=Muted,fontSize=12.sp)
            if(s.uploadError.isNotBlank())Text(s.uploadError,color=MaterialTheme.colors.error,fontSize=12.sp)
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.End){
                TextButton(onClick=vm::cancelMessageEdit){Text("取消")}
                Button(onClick=vm::saveMessageEdit,enabled=s.connected&&!s.sending&&!s.running&&!s.uploading&&(s.messageEditText.isNotBlank()||s.messageEditImages.isNotEmpty()||s.messageEditUploads.isNotEmpty()||s.messageEditAttachments.isNotEmpty()),modifier=Modifier.testTag("messageEditSave")){Text("保存并发送")}
            }
        }}
        if(pairing) key(pairingRequest){NativePairingSheet(vm,onRemoteDesktop={openComputerRemoteDesktop()},initialSettingsExpanded=pairingSettingsInitially){pairing=false}}
        if(settings)NativeModelSettings(vm){settings=false}
        pairPrompt?.pending?.let{link->NativePairLinkConfirm(vm,pairPrompt,link)}
        if(workPanel.isNotEmpty()){
            val workspaceScroll=rememberScrollState()
            val fileList=workPanel=="文件"&&s.file==null
            Sheet(workPanel,{workPanel=""},stableHeight=true,bodyScrollState=if(fileList)null else workspaceScroll,onBack=::backInWorkspace){
                Crossfade(targetState=workPanel,animationSpec=tween(180),label="workPanel"){panel->
                    NativeWorkspace(vm,panel,if(fileList)Modifier.fillMaxSize() else Modifier.fillMaxWidth())
                }
            }
        }
        if(approvalSheetVisible&&pendingApproval!=null)Sheet(if(questionSheetVisible)"需要你的回答" else "需要你的确认",
            {openedQuestion="";dismissedApprovalKey=pendingApprovalKey},inPlace=questionSheetVisible,
            titleContent=if(!questionSheetVisible)null else {{
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    Text("需要你的回答",Modifier.weight(1f),fontSize=20.sp,fontWeight=FontWeight.SemiBold)
                    TextButton(onClick={
                        vm.ignoreQuestion(pendingApproval)
                        openedQuestion=""
                        ignoreRevision++
                    }){Text("忽略",color=Muted)}
                }
            }}){
            if(pendingApproval.approvalType=="question")NativeQuestions(vm,pendingApproval)
            else {Text(pendingApproval.title,fontSize=16.sp,fontWeight=FontWeight.Medium);val detail=nativeApprovalDetail(pendingApproval.detail);if(detail.isNotBlank())Text(detail,Modifier.padding(vertical=10.dp),fontSize=14.sp);Row{TextButton(enabled=!vm.currentWorkBusy(),onClick={haptics.longPress();vm.approve(pendingApproval.approvalId,false)}){Text("拒绝")};ApprovalButton(enabled=!vm.currentWorkBusy(),onClick={haptics.longPress();vm.approve(pendingApproval.approvalId,true)}){Text("允许")}}}
        }
        goalEditor?.let{objective->Sheet("编辑目标",{goalEditor=null},inPlace=true,dismissEnabled=!goalSaving){
            NativeGoalEditContent(objective,{if(!goalSaving){goalEditor=it;goalError=""}},goalSaving,vm.goalWorkBusy(s.threadId),goalError,"目标内容","保存",original=goalOriginal){
                if(!goalSaving){goalSaving=true;goalError="";vm.updateGoal(s.threadId,objective=objective.trim(),expectedObjective=goalOriginal,onSaved={goalSaving=false;goalEditor=null},onFailed={goalSaving=false;goalError=it})}
            }
        }}
        s.outputDirectory?.let{directory->NativeOutputDirectoryPreview(directory,s.fileBusy,s.fileMessage,s.fileError,
            vm::openOutputDirectoryEntry,vm::outputDirectory,vm::retryFile,vm::closeOutputDirectory)}
        s.markdown?.let{NativeDocumentPreview(vm,it,vm::closeMarkdown,overlay=taskNoticeOverlay.takeIf{s.pdf==null&&s.openedImage==null})}
        s.pdf?.let{pdf->key(pdf){NativePdfPreview(pdf,vm::closePdf,overlay=taskNoticeOverlay.takeIf{s.openedImage==null})}}
        s.openedImage?.let{image->key(image.endpoint,image.bitmap){NativeImagePreview(image.bitmap,vm,image.endpoint,vm::closeImage,image.endpoints,image.endpoints.indexOf(image.endpoint).coerceAtLeast(0),image.thumbnails,overlay=taskNoticeOverlay,initialFullSize=image.fullSize)}}
        LaunchedEffect(s.fileFeedbackVisible,s.fileBusy,s.fileError,s.markdown){
            if(s.fileFeedbackVisible&&!s.fileBusy&&s.fileError.isBlank()&&s.markdown==null){delay(5000);vm.hideFileFeedback()}
        }
        if(s.fileFeedbackVisible&&s.markdown==null){
        val feedbackBackdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
        androidx.compose.ui.window.Popup(alignment=Alignment.TopCenter){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides feedbackBackdrop){
            NativeFileFeedback(s.fileBusy,s.fileMessage,s.fileError,vm::retryFile,vm::hideFileFeedback,
                Modifier.widthIn(max=560.dp).statusBarsPadding().padding(horizontal=16.dp).padding(top=64.dp),
                progress=s.fileProgress,onCancel=vm::cancelFile)
            }
        }
        }
        }
        NativeSheetPortal(sheetHost,suspended=s.markdown!=null||s.pdf!=null||s.openedImage!=null)
    }
}
}
}
@Composable internal fun NativeFileFeedback(busy:Boolean,message:String,error:String,onRetry:()->Unit,onDismiss:()->Unit,modifier:Modifier=Modifier,kind:NativeGlassKind=NativeGlassKind.PANEL,progress:NativeFileProgress?=null,onCancel:(()->Unit)?=null){
    val context=LocalContext.current
    val fraction=progress?.totalBytes?.takeIf{it>0}?.let{(progress.downloadedBytes.toDouble()/it).toFloat().coerceIn(0f,1f)}
    var waiting by remember(busy,progress?.downloadedBytes){mutableStateOf(false)}
    LaunchedEffect(busy,progress?.downloadedBytes){if(busy){delay(5000);waiting=true}}
    NativeLiquidSurface(modifier.fillMaxWidth().testTag("fileFeedback"),shape=Radius.Notice,kind=kind){
        Column(Modifier.padding(start=18.dp,end=6.dp,top=6.dp,bottom=if(busy)12.dp else 6.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
            Row(verticalAlignment=Alignment.CenterVertically){
                Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)){
                    Text(error.ifBlank{message},fontSize=13.sp,color=if(error.isNotBlank())MaterialTheme.colors.error else Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
                    if(progress!=null){
                        val done=android.text.format.Formatter.formatShortFileSize(context,progress.downloadedBytes)
                        val total=progress.totalBytes?.let{android.text.format.Formatter.formatShortFileSize(context,it)}
                        Text(listOfNotNull(if(total!=null)"$done / $total" else "已下载 $done",fraction?.let{"${(it*100).toInt()}%"}).joinToString(" · "),fontSize=12.sp,color=Muted,modifier=Modifier.testTag("fileDownloadProgress"))
                    }
                    if(busy&&waiting&&(fraction==null||fraction<1f))Text("网络较慢，等待传输",fontSize=12.sp,color=Muted)
                }
                if(busy&&onCancel!=null)TextButton(onClick=onCancel,modifier=Modifier.testTag("cancelFileDownload")){Text("取消")}
                if(!busy){
                    TextButton(onClick=onRetry){Text("重试")}
                    IconButton(onClick=onDismiss,modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭文件提示",Modifier.size(16.dp),Muted)}
                }
            }
            if(busy){
                if(fraction!=null)LinearProgressIndicator(fraction,Modifier.fillMaxWidth().testTag("fileDownloadBar"),color=Muted)
                else LinearProgressIndicator(Modifier.fillMaxWidth().testTag("fileDownloadBar"),color=Muted)
            }
        }
    }
}
@Composable internal fun NativeUploadError(message:String,onRetry:(()->Unit)?,onDismiss:()->Unit){
    var details by remember(message){mutableStateOf(false)}
    Row(Modifier.fillMaxWidth().padding(vertical=4.dp).clip(Radius.Field).background(MaterialTheme.colors.error.copy(alpha=0.07f)).padding(start=8.dp).testTag("uploadError"),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(R.drawable.ic_lucide_circle_alert,null,Modifier.size(16.dp),MaterialTheme.colors.error)
        Text(message.substringBefore("\n\n"),Modifier.weight(1f).padding(horizontal=8.dp,vertical=6.dp),fontSize=12.sp,color=Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
        TextButton(onClick={onRetry?.invoke()},enabled=onRetry!==null){Text("重试",fontSize=12.sp)}
        TextButton(onClick={details=true}){Text("详情",fontSize=12.sp)}
        IconButton(onClick=onDismiss,modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭上传提示",Modifier.size(16.dp),Muted)}
    }
    if(details)Sheet("附件上传失败",{details=false}){NativeErrorDetail(ChatEvent(type="error",threadId="",detail=message))}
}
@Composable internal fun NativeUploadStatus(message:String,progress:NativeUploadProgress?,onCancel:()->Unit){
    val fraction=progress?.totalBytes?.takeIf{it>0}?.let{(progress.sentBytes.toDouble()/it).toFloat().coerceIn(0f,1f)}
    val detail=when{
        progress?.waitingForResponse==true->"等待电脑确认"
        fraction!=null->"${(fraction*100).toInt()}%"
        progress!=null->"已传输 ${android.text.format.Formatter.formatShortFileSize(LocalContext.current,progress.sentBytes)}"
        else->""
    }
    Row(Modifier.fillMaxWidth().padding(start=6.dp).testTag("uploadStatus"),verticalAlignment=Alignment.CenterVertically){
        if(fraction!=null&&progress?.waitingForResponse!=true)CircularProgressIndicator(fraction,Modifier.size(14.dp),strokeWidth=2.dp,color=Muted)
        else CircularProgressIndicator(Modifier.size(14.dp),strokeWidth=2.dp,color=Muted)
        Text(listOf(message,detail).filter{it.isNotBlank()}.joinToString(" · "),Modifier.weight(1f).padding(horizontal=8.dp),fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
        TextButton(onClick=onCancel,modifier=Modifier.testTag("cancelUpload")){Text("取消",fontSize=12.sp)}
    }
}
@Composable internal fun NativeWelcome(harness:String){
    Column(Modifier.fillMaxWidth().padding(horizontal=24.dp,vertical=24.dp),horizontalAlignment=Alignment.CenterHorizontally){
        NativeHarnessIcon(harness,Modifier.size(40.dp),AppColor.PlaceholderIcon)
        Spacer(Modifier.height(16.dp))
        Text(if(harness=="codex")"开始构建" else "开始新任务",fontSize=25.sp,fontWeight=FontWeight.Medium)
    }
}
@Composable private fun NativeWorkspaceControl(project:Project?,enabled:Boolean,choose:()->Unit,modifier:Modifier=Modifier){
    Row(modifier.fillMaxWidth().heightIn(min=40.dp).clip(Radius.Control).clickable(enabled=enabled,onClick=choose).padding(horizontal=9.dp,vertical=8.dp).testTag("workspaceControl"),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(R.drawable.ic_lucide_folder,null,Modifier.size(16.dp),Muted)
        Text(project?.name?:"选择工作区",Modifier.weight(1f).padding(horizontal=8.dp),fontSize=13.sp,color=if(project==null)Muted else Ink,maxLines=1,overflow=TextOverflow.Ellipsis)
        ModernIcon(R.drawable.ic_lucide_chevron_down,"选择工作区",Modifier.size(14.dp),Muted)
    }
}
@Composable private fun NativeWorkspacePicker(projects:List<Project>,selectedPath:String,hasMore:Boolean,loading:Boolean,close:()->Unit,select:(Project?)->Unit,addExisting:()->Unit,create:()->Unit,loadMore:()->Unit){
    var query by remember{mutableStateOf("")}
    val matching=projects.filter{query.isBlank()||it.name.contains(query,true)||it.path.contains(query,true)}
    Sheet("工作区",close){
        Entry(query,{query=it},"搜索名称或路径",modifier=Modifier.fillMaxWidth().padding(bottom=12.dp),label="搜索工作区")
        if(query.isBlank())ActionRow(if(selectedPath.isBlank())R.drawable.ic_lucide_check else R.drawable.ic_lucide_folder,"不选择工作区"){select(null)}
        matching.forEach{project->
            val selected=selectedPath.isNotBlank()&&nativePath(project.path)==nativePath(selectedPath)
            Row(Modifier.fillMaxWidth().testTag("workspace:${project.id}").clip(Radius.Control).clickable{select(project)}.padding(horizontal=10.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_folder,null,Modifier.size(19.dp),Muted)
                Column(Modifier.weight(1f).padding(horizontal=12.dp)){
                    Text(project.name,fontSize=15.sp,fontWeight=if(selected)FontWeight.Medium else FontWeight.Normal,maxLines=1,overflow=TextOverflow.Ellipsis)
                    Text(nativeDisplayPath(project.path),Modifier.padding(top=3.dp),fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)
                }
                if(selected)ModernIcon(R.drawable.ic_lucide_check,"已选择",Modifier.size(18.dp))
            }
        }
        if(matching.isEmpty())Text(if(query.isBlank())"尚未添加工作区" else "没有匹配的工作区",Modifier.padding(horizontal=10.dp,vertical=16.dp),fontSize=14.sp,color=Muted)
        if(hasMore)TextButton(onClick=loadMore,enabled=!loading,modifier=Modifier.fillMaxWidth()){Text(if(loading)"加载中…" else "加载更多工作区")}
        Divider(Modifier.padding(vertical=8.dp),color=GlassEdge)
        ActionRow(R.drawable.ic_lucide_folder,"添加已有工作区"){addExisting()}
        ActionRow(R.drawable.ic_lucide_plus,"新建空工作区"){create()}
    }
}
@Composable private fun NativeQueueDock(vm:NativeViewModel,queue:List<NativeQueued>,running:Boolean,onEdit:(NativeQueued)->Unit){
    val clipboard=LocalClipboardManager.current
    val operationId=vm.queuedOperationId()
    vm.queuedRestoreNotice().takeIf{it.isNotBlank()}?.let{notice->NativeLiquidSurface(modifier=Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=2.dp).testTag("queuedRestoreNotice"),shape=Radius.Card,color=Wash,kind=NativeGlassKind.DOCK){Text(notice,Modifier.padding(horizontal=12.dp,vertical=8.dp),fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)}}
    queue.firstOrNull{it.error.isNotBlank()}?.let{q->NativeLiquidSurface(modifier=Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=2.dp).testTag("queuedActionError"),shape=Radius.Card,color=Wash,kind=NativeGlassKind.DOCK){Text(nativeQueueError(q.error),Modifier.padding(horizontal=12.dp,vertical=8.dp),fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=2,overflow=TextOverflow.Ellipsis)}}
    AnimatedVisibility(queue.isNotEmpty(),enter=fadeIn(tween(120)),exit=androidx.compose.animation.ExitTransition.None) {Column(Modifier.padding(horizontal=12.dp).heightIn(max=104.dp).verticalScroll(rememberScrollState())){queue.forEach{q->key(q.id){
                    NativeLiquidSurface(modifier=Modifier.testTag("queued:${q.id}").fillMaxWidth().padding(vertical=2.dp).height(42.dp),shape=Radius.Card,color=Wash,kind=NativeGlassKind.DOCK){
                    Row(Modifier.fillMaxWidth().padding(start=12.dp,end=2.dp),verticalAlignment=Alignment.CenterVertically){ModernIcon(R.drawable.ic_lucide_clock_3,null,Modifier.size(16.dp),Muted);Text(q.text.ifBlank{"${q.images.size} 张图片 · ${q.uploads.size} 个文件"},Modifier.weight(1f).padding(start=NativeConversationTextInset-28.dp),maxLines=1,overflow=TextOverflow.Ellipsis,fontSize=13.sp);if(operationId==q.id||q.status=="sending"||q.error.isNotBlank()||q.status=="failed")Text(if(operationId==q.id)"处理中" else if(q.status=="sending")"发送中" else "待处理",fontSize=11.sp,color=Muted,maxLines=1,modifier=Modifier.padding(start=6.dp))
                        var show by remember(q.id){mutableStateOf(false)}
                        Box{
                            Box(Modifier.size(34.dp).clip(Radius.Button).clickable{show=true},contentAlignment=Alignment.Center){ModernIcon(R.drawable.ic_lucide_ellipsis,"待发消息操作",Modifier.size(18.dp),Muted)}
                            ModernDropdown(show,{show=false},218.dp){Column(Modifier.padding(6.dp)){
                                if(q.error.isNotBlank()){
                                    Text(nativeQueueError(q.error),Modifier.padding(10.dp),fontSize=12.sp,color=Muted,maxLines=3,overflow=TextOverflow.Ellipsis)
                                    PopupMenuRow(R.drawable.ic_lucide_copy,"复制错误详情"){clipboard.setText(AnnotatedString(q.error));show=false}
                                }
                                PopupMenuRow(R.drawable.ic_lucide_copy,"复制文字"){clipboard.setText(AnnotatedString(q.text));show=false}
                                PopupMenuRow(R.drawable.ic_lucide_square_pen,"编辑消息"){show=false;onEdit(q)}
                                if(q.status!="sending"&&operationId.isEmpty()){
                                if(q.canSteer)PopupMenuRow(R.drawable.ic_lucide_corner_down_right,"改为引导"){show=false;vm.queueAction(q,"steer")}
                                if(!running&&q.status!="failed"&&queue.firstOrNull()?.id==q.id)PopupMenuRow(R.drawable.ic_lucide_corner_down_right,"发送下一条"){show=false;vm.queueAction(q,"retry")}
                                if(queue.indexOf(q)>0&&queue[queue.indexOf(q)-1].status!="sending")PopupMenuRow(R.drawable.ic_lucide_arrow_up,"上移"){show=false;vm.moveQueued(q,"up")}
                                if(queue.indexOf(q)<queue.lastIndex)PopupMenuRow(R.drawable.ic_lucide_arrow_down,"下移"){show=false;vm.moveQueued(q,"down")}
                                if(q.status=="failed")PopupMenuRow(R.drawable.ic_lucide_rotate_cw,"重试"){show=false;vm.queueAction(q,"retry")}
                                PopupMenuRow(R.drawable.ic_lucide_x,"取消发送",danger=true){show=false;vm.queueAction(q,"delete")}
                                }
                            }}
                        }
                    }
                    }
                }}}}
}
@Composable internal fun NativeGoalEditContent(objective:String,change:(String)->Unit,saving:Boolean,busy:Boolean,error:String,hint:String,saveLabel:String,modifier:Modifier=Modifier,original:String?=null,save:()->Unit){
    Column(modifier.fillMaxWidth()){
        Entry(objective,change,hint,modifier=Modifier.fillMaxWidth().testTag("goalEditor"),enabled=!saving)
        if(error.isNotBlank())Text(error,Modifier.padding(top=10.dp).testTag("goalSaveError"),color=MaterialTheme.colors.error,fontSize=13.sp)
        Button(onClick=save,enabled=objective.isNotBlank()&&objective.trim()!=original?.trim()&&!saving&&!busy,modifier=Modifier.fillMaxWidth().padding(top=12.dp).testTag("goalSave")){Text(if(saving)"保存中…" else saveLabel)}
    }
}
@Composable internal fun NativeGoalDock(vm:NativeViewModel,threadId:String,goal:NativeGoal,onEdit:(String)->Unit={}){
    var expanded by remember(threadId){mutableStateOf(false)}
    val expansion=updateTransition(expanded,label="goalExpansion")
    val chevronAngle=expansion.animateFloat(transitionSpec={chevronMotion()},label="goalChevron"){if(it)90f else 0f}
    val expandInteraction=remember{MutableInteractionSource()}
    val expandPressed by expandInteraction.collectIsPressedAsState()
    val pressFill=animateColorAsState(if(expandPressed)Ink.copy(alpha=0.06f) else Color.Transparent,tween(if(expandPressed)80 else 120,easing=ControlEase),label="goalPress")
    val status=when(goal.status){"active"->if(vm.state.running)"进行中" else "已就绪";"paused"->"已暂停";"blocked"->"受阻";"usage_limited"->"用量限制";"budget_limited"->"预算限制";else->goal.status}
    Column(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=4.dp)){
        NativeLiquidSurface(shape=Radius.Composer,color=Wash,kind=NativeGlassKind.DOCK,modifier=Modifier.fillMaxWidth().testTag("goalChip")){
            Column {Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                Row(Modifier.fillMaxWidth().testTag("goalExpand").clip(Radius.Composer).drawBehind{drawRect(pressFill.value)}.clickable(interactionSource=expandInteraction,indication=null){expanded=!expanded}.padding(horizontal=12.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_circle_dot,null,Modifier.size(18.dp).testTag("goalHeaderIcon"),Muted)
                NativeGoalHeaderText("目标：${goal.objective}",14.sp,Ink,Modifier.weight(1f).padding(start=8.dp).testTag("goalHeaderTitle"))
                NativeGoalElapsed(threadId,goal,vm.state.connected&&vm.state.running)
                NativeGoalHeaderText(status,12.sp,Muted,Modifier.padding(start=8.dp).testTag("goalHeaderStatus"))
                ModernIcon(R.drawable.ic_lucide_chevron_right,null,Modifier.padding(start=2.dp).size(16.dp).graphicsLayer{rotationZ=chevronAngle.value},Muted)
                }
            }
            expansion.AnimatedVisibility(visible={it},enter=disclosureEnter(),exit=disclosureExit()){Column(Modifier.padding(start=NativeConversationTextInset,end=12.dp,bottom=2.dp),verticalArrangement=Arrangement.spacedBy(2.dp)){
                SelectionContainer{Text(goal.objective,Modifier.testTag("goalObjective"),fontSize=14.sp,lineHeight=21.sp)}
                if(goal.tokenBudget!=null)Text("已用 ${nativeTokenCount(goal.tokensUsed)} / ${nativeTokenCount(goal.tokenBudget)} tokens",fontSize=12.sp,color=Muted)
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.End){TextButton(onClick={onEdit(goal.objective)},enabled=!vm.goalWorkBusy(threadId),contentPadding=PaddingValues(horizontal=8.dp,vertical=4.dp),modifier=Modifier.testTag("goalEdit").semantics{contentDescription="编辑目标"}){Text("修改",fontSize=13.sp)};TextButton(onClick={if(goal.status=="active")vm.updateGoal(threadId,status="paused") else vm.continueGoal(threadId)},enabled=vm.state.connected&&!vm.goalWorkBusy(threadId),contentPadding=PaddingValues(horizontal=8.dp,vertical=4.dp),modifier=Modifier.testTag("goalContinue")){Text(if(vm.goalWorkBusy(threadId))"处理中…" else if(goal.status=="active")"暂停" else "继续",fontSize=13.sp)};TextButton(onClick={vm.updateGoal(threadId,status="complete")},enabled=vm.state.connected&&!vm.goalWorkBusy(threadId),contentPadding=PaddingValues(horizontal=8.dp,vertical=4.dp),modifier=Modifier.testTag("goalClose").semantics{contentDescription="关闭目标"}){Text("关闭目标",fontSize=13.sp)}}
                vm.goalError(threadId).takeIf{it.isNotBlank()}?.let{Text(it,Modifier.testTag("goalActionError").padding(bottom=8.dp),fontSize=12.sp,color=MaterialTheme.colors.error)}
            }} }
        }
    }
}
@Composable internal fun NativeSessionId(id:String,modifier:Modifier=Modifier){
    val density=LocalDensity.current
    val measurer=rememberTextMeasurer()
    val style=androidx.compose.material.LocalTextStyle.current
    BoxWithConstraints(modifier){
        val available=with(density){(maxWidth-1.dp).roundToPx()}
        val size=remember(id,available,density,measurer,style){
            (0..14).map{(12f-it*0.25f).sp}.firstOrNull{candidate->
                measurer.measure(id,style.copy(fontFamily=FontFamily.Monospace,fontSize=candidate,letterSpacing=0.sp),softWrap=false,maxLines=1).size.width<=available
            }?:8.5.sp
        }
        // Keep UUIDs intact at normal widths; very large accessibility fonts can scroll.
        Text(id,fontFamily=FontFamily.Monospace,fontSize=size,letterSpacing=0.sp,maxLines=1,softWrap=false,
            modifier=Modifier.horizontalScroll(rememberScrollState()).testTag("sessionContextId"))
    }
}
@Composable private fun NativeToolbarText(text:String,size:TextUnit,lineHeight:TextUnit,weight:FontWeight,color:Color,modifier:Modifier=Modifier){
    val density=LocalDensity.current
    val typeface=androidx.compose.ui.platform.LocalFontFamilyResolver.current.resolve(FontFamily.Default,weight).value as android.graphics.Typeface
    val leftBearing=remember(text,size,density,typeface){
        val paint=android.graphics.Paint().apply{this.typeface=typeface;textSize=with(density){size.toPx()}}
        android.graphics.Rect().also{paint.getTextBounds(text,0,text.length,it)}.left
    }
    // CJK and Latin glyphs start at different offsets inside their text boxes.
    // Align their visible left edges using the same font Android renders.
    Text(text,fontSize=size,lineHeight=lineHeight,fontFamily=FontFamily.Default,fontWeight=weight,color=color,
        style=TextStyle(platformStyle=PlatformTextStyle(includeFontPadding=false)),maxLines=1,overflow=TextOverflow.Ellipsis,
        modifier=modifier.layout{measurable,constraints->
            val child=measurable.measure(constraints)
            layout(child.width,child.height){child.placeRelative(-leftBearing,0)}
        })
}
@Composable private fun NativeGoalHeaderText(text:String,size:TextUnit,color:Color,modifier:Modifier=Modifier,monospace:Boolean=false){
    val density=LocalDensity.current
    val ink=remember(text,size,density,monospace){
        val paint=android.graphics.Paint().apply{
            textSize=with(density){size.toPx()}
            typeface=if(monospace)android.graphics.Typeface.MONOSPACE else android.graphics.Typeface.DEFAULT
        }
        android.graphics.Rect().also{paint.getTextBounds(text,0,text.length,it)}
    }
    // Latin digits and CJK text have different ink bounds even on one baseline.
    // Place the visible glyphs around the row centre, matching the adjacent icons.
    Text(text,color=color,fontSize=size,fontWeight=FontWeight.Normal,fontFamily=if(monospace)FontFamily.Monospace else FontFamily.Default,
        style=TextStyle(lineHeight=20.sp,platformStyle=PlatformTextStyle(includeFontPadding=false)),maxLines=1,overflow=TextOverflow.Ellipsis,
        modifier=modifier.layout{measurable,constraints->
            val child=measurable.measure(constraints)
            val offset=(child.height/2f-child[FirstBaseline]-(ink.top+ink.bottom)/2f).roundToInt()
            layout(child.width,child.height){child.placeRelative(0,offset)}
        })
}
@Composable private fun NativeGoalElapsed(threadId:String,goal:NativeGoal,running:Boolean){
    val clock=remember(threadId,goal.id){GoalRunClock()}
    var seconds by remember(threadId,goal.id){mutableStateOf(goal.timeUsedSeconds)}
    val active=goal.status=="active"&&running
    LaunchedEffect(clock,goal.timeUsedSeconds,active){
        do {
            seconds=clock.sample(goal.timeUsedSeconds,active,android.os.SystemClock.elapsedRealtime())
            if(!active||seconds==null)break
            delay(1000)
        }while(true)
    }
    goalRunTime(seconds)?.let{description->
        val elapsed=seconds!!.coerceAtLeast(0)
        val label="${elapsed/3600}:${(elapsed%3600/60).toString().padStart(2,'0')}:${(elapsed%60).toString().padStart(2,'0')}"
        NativeGoalHeaderText(label,11.sp,Muted,Modifier.padding(start=6.dp).testTag("goalRunTime").semantics{contentDescription=description},monospace=true)
    }
}
@Composable private fun NativeModelSettings(vm:NativeViewModel,close:()->Unit){
    val s=vm.state
    LaunchedEffect(s.model,s.connected){if(s.connected)vm.loadModelEfforts()}
    val routeHints=remember(s.models){nativeModelRouteHints(s.models)}
    val model=s.models.find{it.id==s.model}
    var expanded by remember{mutableStateOf(false)}
    var search by remember{mutableStateOf("")}
    Sheet("模型与思考强度",close){
        Text("模型",fontSize=13.sp,color=Muted,modifier=Modifier.padding(start=4.dp,bottom=8.dp,top=8.dp))
        val compactModel=model?.let(::nativeCompactModelLabel)
        Row(Modifier.fillMaxWidth().clip(Radius.Section).background(MaterialTheme.colors.surface).clickable{expanded=!expanded}.semantics{contentDescription=if(expanded)"收起模型列表" else "选择模型"}.padding(horizontal=16.dp,vertical=15.dp),verticalAlignment=Alignment.CenterVertically){
            compactModel?.let{label->NativeModelBrandMark(label,20.dp,Ink,Modifier.padding(end=9.dp))}
            Text(compactModel?.text?:"选择模型",Modifier.weight(1f),fontSize=16.sp,fontWeight=FontWeight.Medium,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
        AnimatedVisibility(expanded,enter=disclosureEnter(),exit=disclosureExit()){Column{
            Spacer(Modifier.height(8.dp));Entry(search,{search=it},"搜索模型")
            val searching=search.isNotBlank()
            val channelModels=s.models.filter{it.available&&nativeModelBelongsToHarness(it,s.harness)}
            val matches=if(!searching)channelModels
                else channelModels.map{it to fuzzyModelScore(search,it.id,it.name,listOfNotNull(it.providerName,it.providerId,nativeModelDisplayName(it)).joinToString(" "))}
                    .filter{it.second>=0}.sortedWith(compareBy({-it.second},{it.first.id})).map{it.first}
            if(matches.isEmpty())Text("没有匹配的模型",color=Muted,modifier=Modifier.padding(12.dp))
            Column(Modifier.heightIn(max=220.dp).verticalScroll(rememberScrollState()).padding(top=4.dp)){
                nativeModelGroups(matches).forEach{group->
                    if(group.name.isNotBlank())Text(group.name,Modifier.fillMaxWidth().padding(horizontal=14.dp,vertical=8.dp).testTag("settingsModelProvider:${group.id}"),fontSize=12.sp,fontWeight=FontWeight.Medium,color=Muted)
                    group.models.forEach{m->
                    val compact=nativeCompactModelLabel(m)
                    val detail=listOfNotNull(nativeModelProviderLabel(m).takeIf{group.name.isBlank()},routeHints[m.id]).joinToString(" · ")
                    val hidden=vm.modelHidden(m.id)
                    Row(Modifier.fillMaxWidth().clip(Radius.Field).clickable{vm.chooseModel(m.id);expanded=false;search=""}.padding(start=14.dp,end=4.dp,top=12.dp,bottom=12.dp),verticalAlignment=Alignment.CenterVertically){
                    NativeModelBrandMark(compact,19.dp,if(hidden)Muted.copy(alpha=.55f) else Ink,Modifier.padding(end=8.dp))
                    Column(Modifier.weight(1f)){
                        Text(compact.text,fontSize=15.sp,color=if(hidden)Muted else Ink,maxLines=2,overflow=TextOverflow.Ellipsis)
                        if(detail.isNotBlank())Text(detail,Modifier.padding(top=3.dp),fontSize=11.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    if(m.id==s.model)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(19.dp))
                    IconButton(onClick={vm.setModelVisible(m.id,hidden)},modifier=Modifier.size(44.dp).testTag("modelVisibility:${m.id}")){ModernIcon(if(hidden)R.drawable.ic_lucide_eye_off else R.drawable.ic_lucide_eye,if(hidden)"显示模型" else "隐藏模型",Modifier.size(17.dp),if(hidden)Muted else Muted.copy(alpha=.75f))}
                    }
                }
                }
            }
            if(vm.hasHiddenModels())TextButton(onClick={vm.clearHiddenModels()},modifier=Modifier.padding(start=4.dp)){Text("显示全部模型")}
        }}
        val efforts=model?.efforts.orEmpty()
        when{
            s.modelEffortLoading->Text("读取思考强度…",Modifier.padding(top=16.dp),fontSize=13.sp,color=Muted)
            s.modelEffortError.isNotBlank()->TextButton(onClick={vm.loadModelEfforts(true)}){Text("思考强度读取失败，点击重试")}
            efforts.isEmpty()->Text("无可调思考强度",Modifier.padding(top=16.dp),fontSize=13.sp,color=Muted)
            efforts.size==1->Text("思考强度 · ${modelEffortName(model,efforts.first())}",Modifier.padding(top=16.dp),fontSize=13.sp,color=Muted)
            else->EffortSlider(efforts,s.effort,vm::effort,model=model)
        }
        Text("执行权限",fontSize=13.sp,color=Muted,modifier=Modifier.padding(start=4.dp,top=22.dp,bottom=8.dp))
        Text(if(s.harness=="antigravity")"工具操作自动执行；更改对新任务生效" else "对新任务生效",fontSize=12.sp,color=Muted,modifier=Modifier.padding(start=4.dp,bottom=8.dp))
        Column(Modifier.fillMaxWidth().clip(Radius.Section).background(MaterialTheme.colors.surface)){
            (if(s.harness=="antigravity")listOf("auto" to "自动审批","full" to "完全访问") else listOf("ask" to "询问","auto" to "自动审批","full" to "完全访问")+if(s.harness=="codex")listOf("custom" to "自定义 (config.toml)")else emptyList()).forEach{(value,label)->
                Row(Modifier.fillMaxWidth().clickable{vm.permission(value)}.padding(horizontal=16.dp,vertical=13.dp),verticalAlignment=Alignment.CenterVertically){
                    Text(label,Modifier.weight(1f),fontSize=15.sp)
                    if(s.permission==value)ModernIcon(R.drawable.ic_lucide_check,"已选择",Modifier.size(18.dp),Accent)
                }
            }
        }
        if(s.harness=="codex"){
            Row(Modifier.fillMaxWidth().padding(top=18.dp,bottom=4.dp).clip(Radius.Section).background(MaterialTheme.colors.surface).padding(horizontal=16.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){Column(Modifier.weight(1f)){Text("自动处理 Codex 审批",fontSize=15.sp);Text(if(s.approvalBridgeConnected)"桌面审批通道已连接" else if(s.approvalBridgeConfigured)"桌面审批通道未连接，重启电脑端 Codex 后生效" else "桌面审批桥接尚未安装",fontSize=12.sp,color=Muted)};ModernToggle(s.desktopAutoApprove,s.connected&&!s.remoteApprovalBusy,vm::setRemoteAutoApproval)}
            Text("自动批准操作申请，提问仍需回答",fontSize=12.sp,color=Muted,modifier=Modifier.padding(horizontal=4.dp,vertical=8.dp))
        }
        val context=LocalContext.current
        val notifyPrefs=context.getSharedPreferences("native",0)
        var backgroundNotify by remember{mutableStateOf(notifyPrefs.getBoolean("notify.background",false))}
        Row(Modifier.fillMaxWidth().padding(top=18.dp,bottom=4.dp).clip(Radius.Section).background(MaterialTheme.colors.surface).padding(horizontal=16.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){Column(Modifier.weight(1f)){Text("后台提醒",fontSize=15.sp);Text(if(backgroundNotify)"电脑端请求审批或完成任务时会发送系统通知" else "连接电脑后，在通知栏提醒审批请求与任务完成",fontSize=12.sp,color=Muted)};ModernToggle(backgroundNotify,true){enabled->
            backgroundNotify=enabled
            notifyPrefs.edit().putBoolean("notify.background",enabled).apply()
            if(enabled){
                NotificationHelper.ensureChannels(context)
                runCatching{context.startForegroundService(android.content.Intent(context,NotificationMonitorService::class.java))}
            } else runCatching{context.stopService(android.content.Intent(context,NotificationMonitorService::class.java))}
        }}
    }
}
@Composable private fun NativeThreadRow(t:ThreadRecord,selected:Boolean=false,open:()->Unit,rename:()->Unit,pin:()->Unit,modifier:Modifier=Modifier,pulse:State<Float>?=null,manage:(String)->Unit={},running:Boolean=t.status in setOf("running","starting"),huddle:NativeHuddleMember?=null){
    var menu by remember(t.id){mutableStateOf(false)}
    val haptics=rememberHaptics()
    val liquid=LocalNativeTheme.current.floating
    val selection=if(liquid)Ink.copy(alpha=.07f) else if(MaterialTheme.colors.isLight)AppColor.SelectionLight else AppColor.SelectionDark
    val interaction=remember{MutableInteractionSource()}
    val pressed by interaction.collectIsPressedAsState()
    val rowColor=animateColorAsState(if(pressed)Ink.copy(alpha=0.12f) else if(selected)selection else Color.Transparent,tween(if(pressed)80 else 180,easing=ControlEase),label="threadSelection")
    Box(modifier.fillMaxWidth()){
        Row(Modifier.fillMaxWidth().testTag("threadRow:${t.id}").clip(Radius.Composer).drawBehind{drawRect(rowColor.value)}.combinedClickable(interactionSource=interaction,indication=null,onClick=open,onLongClick={haptics.longPress();menu=true}).heightIn(min=48.dp).padding(vertical=11.dp,horizontal=12.dp),verticalAlignment=Alignment.CenterVertically){
            if(t.pinnedIndex>=0)ModernIcon(R.drawable.ic_lucide_pin,null,Modifier.padding(end=8.dp).size(14.dp),Muted)
            val desktop=t.readOnly&&t.id.startsWith("antigravity-")
            val title=(if(t.source=="cloudCodex")"云端 · " else if(t.readOnly&&!desktop)"云端快照 · " else "")+
                nativeDisplayThreadTitle(if(t.subagent!=null)nativeSubagentPrimaryTitle(t) else subagentLabel(t),"新会话")
            val subMeta=if(t.subagent!=null)nativeSubagentMetaLine(t) else ""
            Column(Modifier.weight(1f)){
                if(running)NativeRunningTitle(title,pulse,Modifier.fillMaxWidth(),fontWeight=if(selected)FontWeight.Medium else FontWeight.Normal)
                else Text(title,fontSize=15.sp,fontWeight=if(selected)FontWeight.Medium else FontWeight.Normal,maxLines=1,overflow=TextOverflow.Ellipsis)
                if(subMeta.isNotBlank())Text(subMeta,fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                if(huddle!=null&&t.subagent!=null)NativeHuddleMetaLines(huddle,title,includeStatus=true)
            }
            if(desktop)Text("桌面",Modifier.padding(start=8.dp).clip(Radius.Inset).background(Muted.copy(alpha=.08f)).padding(horizontal=5.dp,vertical=2.dp),fontSize=10.sp,lineHeight=12.sp,color=Muted,maxLines=1)
            if(!running&&t.unread)Box(Modifier.padding(start=10.dp).size(6.dp).testTag("threadUnread:${t.id}").semantics{contentDescription="完成未读"}.background(Accent,CircleShape))
        }
        NativeThreadActionsMenu(t,menu,{menu=false},rename,pin,manage)
    }
}
@Composable private fun NativeThreadActionsMenu(t:ThreadRecord,expanded:Boolean,dismiss:()->Unit,rename:()->Unit,pin:()->Unit,manage:(String)->Unit){
    val clipboard=LocalClipboardManager.current
    val codex=nativeThreadAgent(t)=="codex"
    ModernDropdown(expanded,dismiss,210.dp){Column(Modifier.padding(6.dp)){
        if(!t.readOnly){
            PopupMenuRow(R.drawable.ic_lucide_pin,if(t.pinnedIndex>=0)"取消置顶" else "置顶"){dismiss();pin()}
            if(codex){
                PopupMenuRow(R.drawable.ic_lucide_folder,"移动到项目或分区"){dismiss();manage("move")}
            }
            PopupMenuRow(R.drawable.ic_lucide_circle_dot,if(t.unread)"标记为已读" else "标记为未读"){dismiss();manage(if(t.unread)"read" else "unread")}
            PopupMenuRow(R.drawable.ic_lucide_pencil,"重命名"){dismiss();rename()}
        }
        PopupMenuRow(R.drawable.ic_lucide_copy,"复制会话 ID"){clipboard.setText(AnnotatedString(t.id));dismiss()}
        if(!t.readOnly){
            if(t.status in setOf("running","starting")||t.goal?.status=="active")Text("运行中，请先停止再归档",Modifier.padding(10.dp),fontSize=12.sp,color=Muted)
            else PopupMenuRow(R.drawable.ic_lucide_archive,"归档"){dismiss();manage("archive")}
        }
    }}
}
@Composable internal fun NativeConversationAgents(threads:List<ThreadRecord>,threadId:String,open:(ThreadRecord)->Unit,modifier:Modifier=Modifier,onClose:(ThreadRecord)->Unit={}){
    val children=remember(threads,threadId){conversationRunningAgents(threads,threadId)}
    val parents=remember(threads){threads.associateBy{it.id}}
    var expanded by remember(threadId,children.isEmpty()){mutableStateOf(false)}
    if(children.isEmpty())return
    Box(modifier.testTag("conversationAgents")){
        ChromeControl({expanded=!expanded},false,Modifier.testTag("conversationAgentsToggle").semantics{contentDescription="子代理 · ${children.size}"}){
            Box(Modifier.size(40.dp),contentAlignment=Alignment.Center){
                ModernIcon(R.drawable.ic_lucide_bot,null,Modifier.size(21.dp).testTag("conversationAgentsIcon"),Muted)
                // The badge never participates in positioning the toolbar icon.
                Box(Modifier.align(Alignment.TopEnd).heightIn(min=14.dp).widthIn(min=14.dp)
                    .background(Ink.copy(alpha=0.06f),CircleShape).padding(horizontal=2.dp),contentAlignment=Alignment.Center){
                    Text(if(children.size>99)"99+" else children.size.toString(),fontSize=8.sp,lineHeight=9.sp,fontWeight=FontWeight.Medium,color=Muted,maxLines=1)
                }
            }
        }
        ModernDropdown(expanded,{expanded=false},280.dp,placement=NativePopupPlacement.ADJACENT){Column(Modifier.padding(6.dp)){
            children.forEach{child->
                Row(Modifier.fillMaxWidth().testTag("conversationAgent:${child.id}").clip(Radius.Field).clickable{expanded=false;open(child)}.padding(horizontal=10.dp,vertical=11.dp),verticalAlignment=Alignment.CenterVertically){
                    Column(Modifier.weight(1f)){
                        Text(nativeSubagentPrimaryTitle(child),fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                        val parent=parents[child.subagent?.parentThreadId]?.takeIf{it.id!=threadId}
                        val meta=nativeSubagentMetaLine(child,listOfNotNull("进行中",parent?.let{if(it.subagent!=null)nativeSubagentPrimaryTitle(it) else it.title}.takeIf{!it.isNullOrBlank()}))
                        Text(meta,fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    if(!child.readOnly&&(nativeThreadAgent(child) in setOf("codex","zcode")||child.subagent?.role=="跨助手"))ChromeButton(R.drawable.ic_lucide_x,"关闭子代理",{onClose(child)},modifier=Modifier.testTag("closeSubagent:${child.id}"))
                    else ModernIcon(R.drawable.ic_lucide_chevron_right,null,Modifier.size(16.dp),Muted)
                }
            }
        }}
    }
}

@Composable private fun NativeSidebarThemeToggle(mode:String,dark:Boolean,onChange:(String)->Unit,modifier:Modifier=Modifier){
    val next=when(mode){"system"->"light";"light"->"dark";else->"system"}
    val currentLabel=if(mode=="system")"自动（${if(dark)"深色" else "浅色"}）" else if(dark)"深色" else "浅色"
    val nextLabel=when(next){"light"->"浅色";"dark"->"深色";else->"自动"}
    IconButton(onClick={onChange(next)},modifier=modifier.size(48.dp).testTag("sidebarAppearanceToggle")
        .semantics{stateDescription=currentLabel}){
        Box(Modifier.size(24.dp)){
            ModernIcon(if(dark)R.drawable.ic_lucide_moon else R.drawable.ic_lucide_sun,
                "切换为${nextLabel}模式",Modifier.align(Alignment.Center).size(20.dp),Muted)
            if(mode=="system")Text("A",Modifier.align(Alignment.BottomEnd).offset(x=5.dp,y=3.dp).semantics{invisibleToUser()},
                fontSize=8.sp,lineHeight=9.sp,fontWeight=FontWeight.Bold,color=Ink)
        }
    }
}

private data class NativeSidebarShortcut(val icon:Int,val label:String,val action:()->Unit)

@Composable private fun NativeSidebarShortcutTile(icon:Int,label:String,modifier:Modifier=Modifier,action:()->Unit){
    val feedback=rememberHaptics()
    Row(modifier.heightIn(min=38.dp).clip(Radius.Field).clickable{feedback.keyTap();action()}.padding(horizontal=8.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(7.dp)){
        ModernIcon(icon,null,Modifier.size(17.dp),Muted)
        Text(label,fontSize=12.sp,color=Ink,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}

@Composable private fun NativeSidebarAction(icon:Int,label:String,status:Color?=null,modifier:Modifier=Modifier,action:()->Unit){
    val feedback=rememberHaptics()
    Row(modifier.fillMaxWidth().heightIn(min=48.dp).clip(Radius.Field).clickable{feedback.keyTap();action()}
        .padding(horizontal=12.dp,vertical=10.dp),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(icon,null,Modifier.size(20.dp),Muted)
        Text(label,Modifier.weight(1f).padding(start=12.dp),fontSize=14.sp,color=Ink,maxLines=1,overflow=TextOverflow.Ellipsis)
        if(status!=null)Box(Modifier.size(6.dp).background(status,CircleShape))
    }
}

private fun nativeLooksLikeModelId(value:String,modelHint:String=""):Boolean {
    val trimmed=value.trim()
    if(trimmed.isBlank())return false
    if(modelHint.isNotBlank()&&trimmed.equals(modelHint.trim(),ignoreCase=true))return true
    if(trimmed.contains("::"))return true
    if(trimmed.contains(':')){
        val prefix=trimmed.substringBefore(':').trim().lowercase()
        if(prefix in nativeHarnesses)return true
    }
    return false
}

internal fun nativeSubagentPrimaryTitle(thread:ThreadRecord):String {
    val sub=thread.subagent?:return nativeCleanReceiptAgentName(thread.title).ifBlank{"${nativeAgentName(nativeThreadAgent(thread))} 子代理"}
    val preset=nativeCleanReceiptAgentName(sub.preset)
    if(preset.isNotBlank())return preset
    val nick=nativeCleanReceiptAgentName(sub.nickname)
    if(nick.isNotBlank()&&!nativeLooksLikeModelId(nick,sub.model))return nick
    val title=nativeCleanReceiptAgentName(thread.title)
    if(title.isNotBlank())return title
    val task=nativeCleanReceiptAgentName(sub.task)
    if(task.isNotBlank())return task
    val role=sub.role.trim()
    if(role.isNotBlank()&&role !in setOf("跨助手","子代理","subagent"))return role
    return "${nativeAgentName(sub.harness.ifBlank{nativeThreadAgent(thread)})} 子代理"
}

internal fun nativeSubagentMetaLine(thread:ThreadRecord,extraParts:List<String> = emptyList()):String {
    val sub=thread.subagent
    val rawModel=sub?.model?.trim().orEmpty().ifBlank{
        sub?.nickname?.trim().orEmpty().takeIf{nativeLooksLikeModelId(it)}.orEmpty()
    }
    val harnessId=sub?.harness?.trim().orEmpty().ifBlank{
        rawModel.takeIf{it.contains("::")}?.substringBefore("::")?.takeIf{it in nativeHarnesses}.orEmpty()
    }.ifBlank{
        if(sub!=null||nativeThreadAgent(thread)!="codex"||thread.id.startsWith("codex-"))nativeThreadAgent(thread) else ""
    }
    val harnessLabel=if(harnessId.isNotBlank())nativeAgentName(harnessId) else ""
    val modelLabel=if(rawModel.isNotBlank())nativeCompactModelName(rawModel) else ""
    val effortLabel=sub?.effort?.trim().orEmpty().takeIf{it.isNotBlank()}?.let(::effortName).orEmpty()
    val tech=listOf(harnessLabel,modelLabel,effortLabel).filter{it.isNotBlank()}.joinToString(" / ")
    return (extraParts+tech).map{it.trim()}.filter{it.isNotBlank()}.joinToString(" · ")
}

internal fun nativeHuddleStatusLabel(status:String):String=when(status){
    "running"->"运行中";"idle"->"空闲";"waiting_approval"->"等待审批";"waiting_lease"->"等待租约";"error"->"错误";else->status
}

@Composable internal fun NativeHuddleMetaLines(huddle:NativeHuddleMember,primaryTitle:String,includeStatus:Boolean=false){
    if(huddle.name.isNotBlank()&&huddle.name!=primaryTitle)Text(huddle.name,fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
    if(includeStatus&&huddle.status.isNotBlank())Text("状态：${nativeHuddleStatusLabel(huddle.status)}",fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
    huddle.currentWork?.let{Text(it,fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)}
    huddle.externalMail.forEach{line->Text(line,fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)}
    if(huddle.charter.isNotBlank())Text(huddle.charter,fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)
    if(huddle.files.isNotEmpty())Text("涉及文件："+huddle.files.take(3).joinToString("、")+if(huddle.files.size>3)" 等${huddle.files.size}个" else "",fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
    if(huddle.initiatorLabel.isNotBlank())Text("发起：${huddle.initiatorLabel}",fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
}

@Composable internal fun NativeSidebarAgent(thread:ThreadRecord,parent:ThreadRecord?,open:()->Unit,close:()->Unit,huddle:NativeHuddleMember?=null){
    Row(Modifier.fillMaxWidth().testTag("sidebarAgent:${thread.id}").clip(Radius.Field).clickable(onClick=open).padding(start=13.dp,top=5.dp,bottom=5.dp),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(R.drawable.ic_lucide_bot,null,Modifier.size(18.dp),Muted)
        Column(Modifier.weight(1f).padding(horizontal=10.dp,vertical=5.dp)){
            val primaryTitle=nativeSubagentPrimaryTitle(thread)
            Text(primaryTitle,fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
            val status=huddle?.status?.takeIf{it.isNotBlank()}?.let(::nativeHuddleStatusLabel)?:if(subagentRunning(thread))"进行中" else when(thread.status){"error","failed"->"失败";"interrupted"->"已停止";"ok","completed"->"已完成";else->"空闲"}
            val meta=nativeSubagentMetaLine(thread,listOfNotNull(status,parent?.let{if(it.subagent!=null)nativeSubagentPrimaryTitle(it) else it.title}.takeIf{!it.isNullOrBlank()}))
            Text(meta,fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(huddle!=null)NativeHuddleMetaLines(huddle,primaryTitle)
        }
        if(!thread.readOnly&&(nativeThreadAgent(thread) in setOf("codex","zcode")||thread.subagent?.role=="跨助手"))IconButton(onClick=close,modifier=Modifier.testTag("closeSidebarAgent:${thread.id}")){ModernIcon(R.drawable.ic_lucide_x,"关闭子代理",Modifier.size(16.dp),Muted)}
    }
}

/** Finished agents behind an explicit "load more" list, so the sidebar never
 * ships the whole archive and the dialog only holds what the user opened. */
@Composable internal fun NativeSubagentHistoryDialog(vm:NativeViewModel,agentRows:List<ThreadRecord>){
    val history=vm.subagentHistory
    if(!history.visible)return
    LaunchedEffect(history.visible){vm.loadHuddleState()}
    val backdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
    Dialog(onDismissRequest=vm::dismissSubagentHistory,properties=DialogProperties(usePlatformDefaultWidth=true)){
        NativeDialogSystemBars(Color.Transparent)
        CompositionLocalProvider(LocalNativeGlassBackdrop provides backdrop){
            NativeGlassSurface(shape=Radius.Panel,kind=NativeGlassKind.MENU,color=MaterialTheme.colors.surface,modifier=Modifier.testTag("subagentHistoryDialog")){
                Column(Modifier.fillMaxWidth().heightIn(max=520.dp).padding(18.dp)){
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                        Column(Modifier.weight(1f)){
                            Text("已结束子代理",fontSize=17.sp,fontWeight=FontWeight.SemiBold)
                            val count=history.parentId?.let{vm.state.subagentHistoryByParent[it]?:0}?:0
                            Text(if(count>0)"共 $count 个 · 按需加载" else "按需加载",fontSize=12.sp,color=Muted)
                        }
                        IconButton(onClick=vm::dismissSubagentHistory,modifier=Modifier.size(40.dp)){ModernIcon(R.drawable.ic_lucide_x,"关闭",Modifier.size(18.dp),Muted)}
                    }
                    Column(Modifier.weight(1f,fill=false).verticalScroll(rememberScrollState()).padding(vertical=6.dp)){
                        history.rows.forEach{child->
                            NativeSidebarAgent(child,agentRows.find{it.id==child.subagent?.parentThreadId},{vm.dismissSubagentHistory();vm.openThread(child)},{vm.dismissSubagentHistory();vm.closeSubagent(child)},huddle=vm.huddleMemberFor(child.id))
                        }
                        if(history.rows.isEmpty()&&!history.loading&&history.error.isBlank())Text("暂无已结束子代理",Modifier.padding(12.dp),fontSize=13.sp,color=Muted)
                        if(history.loading)Row(Modifier.fillMaxWidth().padding(12.dp),verticalAlignment=Alignment.CenterVertically){CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp);Text("正在加载…",Modifier.padding(start=10.dp),fontSize=13.sp,color=Muted)}
                        if(history.error.isNotBlank())Row(Modifier.fillMaxWidth().padding(12.dp),verticalAlignment=Alignment.CenterVertically){Text(history.error,Modifier.weight(1f),fontSize=12.sp,color=MaterialTheme.colors.error);TextButton(onClick={vm.openSubagentHistory(history.parentId.orEmpty())}){Text("重试")}}
                    }
                    if(history.hasMore)TextButton(onClick=vm::loadMoreSubagentHistory,enabled=!history.loading,modifier=Modifier.fillMaxWidth().testTag("subagentHistoryMore")){Text(if(history.loading)"加载中…" else "加载更多",fontSize=13.sp)}
                }
            }
        }
    }
}

@Composable internal fun NativeSidebarThread(t:ThreadRecord,selectedId:String,open:(ThreadRecord)->Unit,rename:(ThreadRecord)->Unit,pin:(ThreadRecord)->Unit,goal:Boolean=false,pulse:State<Float>?=null,manage:(ThreadRecord,String)->Unit={_,_->},running:Boolean=t.status in setOf("running","starting"),huddle:NativeHuddleMember?=null){
    if(goal){
        var menu by remember(t.id){mutableStateOf(false)}
        Box{NativeGoalRow(t,t.id==selectedId,pulse,onLongClick={menu=true}){open(t)};NativeThreadActionsMenu(t,menu,{menu=false},{rename(t)},{pin(t)},{manage(t,it)})}
    }
    else NativeThreadRow(t,t.id==selectedId,{open(t)},{rename(t)},{pin(t)},pulse=pulse,manage={manage(t,it)},running=running,huddle=huddle)
}
@Composable private fun NativeRemoteMatchRow(match:ThreadMatch,open:()->Unit){
    Row(Modifier.fillMaxWidth().clip(Radius.Field).clickable(onClick=open).padding(vertical=10.dp,horizontal=13.dp),verticalAlignment=Alignment.CenterVertically){
        ModernIcon(R.drawable.ic_lucide_file_text,null,Modifier.size(16.dp),Muted)
        Column(Modifier.weight(1f).padding(start=10.dp)){
            Text(nativeDisplayThreadTitle(match.title,"会话"),fontSize=14.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(match.snippet.isNotBlank())Text(match.snippet,fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
    }
}
@Composable private fun NativeGoalRow(t:ThreadRecord,selected:Boolean,pulse:State<Float>?,onLongClick:()->Unit={},open:()->Unit){
    val interaction=remember{MutableInteractionSource()}
    val pressed by interaction.collectIsPressedAsState()
    val liquid=LocalNativeTheme.current.floating
    val selection=if(liquid)Ink.copy(alpha=.07f) else if(MaterialTheme.colors.isLight)AppColor.SelectionLight else AppColor.SelectionDark
    val background=animateColorAsState(if(pressed)Ink.copy(alpha=0.12f) else if(selected)selection else Color.Transparent,tween(if(pressed)80 else 180,easing=ControlEase),label="goalRowSelection")
    Row(Modifier.fillMaxWidth().testTag("runningThread:${t.id}").clip(Radius.Composer).drawBehind{drawRect(background.value)}.combinedClickable(interactionSource=interaction,indication=null,onClick=open,onLongClick=onLongClick).padding(vertical=10.dp,horizontal=12.dp),verticalAlignment=Alignment.CenterVertically){
        Column(Modifier.weight(1f)){
            NativeRunningTitle(nativeDisplayThreadTitle(t.title),pulse,fontSize=14.sp,maxLines=2)
            if(t.projectPath.isNotBlank())Text(t.projectPath.replace('\\','/').trimEnd('/').substringAfterLast('/'),fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
        }
    }
}
@Composable private fun NativeProjectActivityMark(activity:NativeProjectActivity,open:()->Unit){
    // 「运行中」直接点进那条运行：项目行本身的展开点击保持不变。
    val color=studioStatusColor(activity.state)
    Row(Modifier.padding(top=3.dp).clip(Radius.Chip).background(color.copy(alpha=.10f)).clickable(onClick=open).testTag("projectWorkflowActivity").padding(horizontal=6.dp,vertical=3.dp),verticalAlignment=Alignment.CenterVertically){
        Box(Modifier.size(6.dp).clip(CircleShape).background(color))
        Text(nativeProjectActivityLabel(activity),Modifier.padding(start=5.dp),fontSize=11.sp,lineHeight=13.sp,fontWeight=FontWeight.Medium,color=color,maxLines=1,overflow=TextOverflow.Ellipsis)
    }
}
@Composable private fun SidebarHeading(title:String,expanded:Boolean,moveUp:(()->Unit)?=null,moveDown:(()->Unit)?=null,toggle:(()->Unit)?){
    var menu by remember{mutableStateOf(false)}
    val chevron=animateFloatAsState(if(expanded)90f else 0f,chevronMotion(),label="sidebarHeadingChevron")
    Box(Modifier.fillMaxWidth().padding(top=8.dp)){
    Row(Modifier.fillMaxWidth().heightIn(min=44.dp).clip(Radius.Field).combinedClickable(onClick={toggle?.invoke()},onLongClickLabel="调整${title}顺序",onLongClick=if(moveUp!=null||moveDown!=null)({menu=true}) else null).padding(horizontal=12.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
        Text(title,Modifier.weight(1f),fontSize=12.sp,fontWeight=FontWeight.Medium,color=Muted)
        if(toggle!=null)ModernIcon(R.drawable.ic_lucide_chevron_right,if(expanded)"收起$title" else "展开$title",Modifier.size(16.dp).graphicsLayer{rotationZ=chevron.value},Muted)
    }
    ModernDropdown(menu,{menu=false},156.dp){Column(Modifier.padding(6.dp)){
        if(moveUp!=null)PopupMenuRow(R.drawable.ic_lucide_arrow_up,"上移"){menu=false;moveUp.invoke()}
        if(moveDown!=null)PopupMenuRow(R.drawable.ic_lucide_arrow_down,"下移"){menu=false;moveDown.invoke()}
    }}
    }
}
@Composable private fun NativeQueuedDraftRecovery(drafts:List<NativeQueued>,onRestore:(NativeQueued)->Unit){
    if(drafts.isEmpty())return
    val clipboard=LocalClipboardManager.current
    Column(Modifier.fillMaxWidth().padding(horizontal=12.dp).heightIn(max=104.dp).verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(4.dp)){
        drafts.forEach{draft->key(draft.id){
            NativeLiquidSurface(modifier=Modifier.testTag("queuedDraft:${draft.id}").fillMaxWidth(),shape=Radius.Card,color=Wash,kind=NativeGlassKind.DOCK){
            Row(Modifier.fillMaxWidth().padding(start=12.dp,end=4.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_clock_3,null,Modifier.size(16.dp),Muted)
                Column(Modifier.weight(1f).padding(start=NativeConversationTextInset-28.dp,top=6.dp,bottom=6.dp)){
                    Text(draft.text.ifBlank{"${draft.images.size} 张图片 · ${draft.uploads.size} 个文件"},fontSize=13.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
                    Text("已暂停发送，可继续编辑",fontSize=11.sp,color=Muted)
                }
                IconButton(onClick={clipboard.setText(AnnotatedString(draft.text))},modifier=Modifier.size(40.dp)){
                    ModernIcon(R.drawable.ic_lucide_copy,"复制文字",Modifier.size(16.dp),Muted)
                }
                TextButton(onClick={onRestore(draft)}){
                    Text("继续编辑",fontSize=12.sp)
                }
            }
            }
        }}
    }
}
@Composable private fun nativeEffortColor(effort:String,normal:Color,ultra:Boolean=false):Color=
    if(effort=="ultra"||ultra){if(LocalNativeTheme.current.dark)AppColor.UltraDark else AppColor.UltraLight}else normal

@Composable private fun NativeEffortBadge(model:NativeModel?,effort:String,modifier:Modifier=Modifier){
    val ultra=nativeUltraEffortLevel(model,model?.efforts.orEmpty())==effort
    val color=nativeEffortColor(effort,Ink,ultra)
    Text(modelEffortName(model,effort),modifier.clip(Radius.Chip).background(color.copy(alpha=.10f)).padding(horizontal=7.dp,vertical=1.dp),
        fontSize=11.sp,lineHeight=13.sp,fontWeight=FontWeight.SemiBold,color=color,maxLines=1,
        style=TextStyle(platformStyle=PlatformTextStyle(includeFontPadding=false)))
}
// DeepSeek Harness 的 ECNU max/plus 保持原有的纯文本强度显示；Pi 的强度圈已在两处入口恢复，
// 其余助手不受影响。
internal fun isDshEcnuReasoningModel(model:NativeModel?):Boolean {
    if(model==null||model.harness!="deepseek")return false
    val identity="${model.id} ${model.name}".lowercase()
    return Regex("ecnu[-/\", ]+(max|plus)").containsMatchIn(identity)
}

internal fun effortName(s:String)=when(s){
    "default","__default"->"默认"
    "off","disabled","disable"->"关闭"
    "enabled","enable","thinking"->"开启"
    "none"->"无"
    "minimal"->"极低"
    "low"->"低"
    "medium"->"中"
    "high"->"高"
    "xhigh"->"极高"
    "max"->"max"
    "ultra"->"ultra"
    else->s
}
internal fun modelEffortName(model:NativeModel?,value:String):String=if(model?.harness=="pi"&&model.efforts.size==2&&"off" in model.efforts){if(value=="off")"关闭" else "开启"}else effortName(value)

@Composable private fun rememberCaretColor():Color{val transition=rememberInfiniteTransition(label="caret");val alpha by transition.animateFloat(0.15f,1f,infiniteRepeatable(tween(600,easing=androidx.compose.animation.core.LinearEasing),RepeatMode.Reverse),label="caretAlpha");return Muted.copy(alpha=alpha)}
private fun streamingText(text:String,caretColor:Color)=buildAnnotatedString{append(text);withStyle(SpanStyle(color=caretColor)){append(" ▍")}}

@Composable private fun NativeOverlayClose(close:()->Unit,enabled:Boolean=true,label:String="关闭"){
    IconButton(onClick=close,enabled=enabled,modifier=Modifier.size(48.dp)){
        Box(Modifier.size(32.dp).clip(CircleShape).background(Ink.copy(alpha=.055f)),contentAlignment=Alignment.Center){
            ModernIcon(R.drawable.ic_lucide_x,label,Modifier.size(18.dp),if(enabled)Ink else Muted)
        }
    }
}
@Composable private fun CompactForm(title:String,close:()->Unit,body:@Composable ColumnScope.()->Unit){
    if(LocalNativeGlassMode.current.floatingChrome){Sheet(title,close,body=body);return}
    val backdrop=LocalNativeOverlayBackdrop.current?:LocalNativeGlassBackdrop.current
    Dialog(onDismissRequest=close){NativeDialogSystemBars(Color.Transparent);CompositionLocalProvider(LocalNativeGlassBackdrop provides backdrop){NativeGlassSurface(shape=Radius.Panel,kind=NativeGlassKind.MENU,color=MaterialTheme.colors.surface){Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp)){
        Row(verticalAlignment=Alignment.CenterVertically){Text(title,Modifier.weight(1f),fontSize=20.sp,fontWeight=FontWeight.SemiBold);NativeOverlayClose(close)}
        Spacer(Modifier.height(12.dp));body()
    }}}}
}
@Composable internal fun NativeTimelineBlock(vm:NativeViewModel,block:NativeBlock,onQuestionOpen:(String)->Unit,onRead:()->Unit={},inlineActivities:Boolean=true){
    val single=nativeSingleProcessChild(block)
    if(single!=null){
        if(nativeIsReasoningGroup(single.activities))NativeReasoningOnlyBlock(vm,single,onRead)
        else NativeToolGroup(vm,single,onRead,inlineActivities)
        return
    }
    // The turn's checklist rides above whatever block holds its first plan, so
    // the card stays at that point in the transcript while later snapshots
    // update it in place. The completed-turn row renders it through the same
    // section; only the top-level anchored block carries a checklist, so the
    // children never draw a second copy.
    if(block.checklist.isNotEmpty()){
        Column(Modifier.fillMaxWidth()){
            NativeChecklistSection(vm,block,onRead)
            NativeTimelineBlockBody(vm,block,onQuestionOpen,onRead,inlineActivities)
        }
        return
    }
    NativeTimelineBlockBody(vm,block,onQuestionOpen,onRead,inlineActivities)
}
@Composable private fun NativeTimelineBlockBody(vm:NativeViewModel,block:NativeBlock,onQuestionOpen:(String)->Unit,onRead:()->Unit={},inlineActivities:Boolean=true){
    if(block.event.type=="files.summary")NativeFileChangeCard(vm,block,onRead=onRead)
    else if(block.children.isNotEmpty()){
        var expanded by vm.timelineTurnDisclosure(block.event.threadId,block.key,block.children.map{it.key})
        Column(Modifier.fillMaxWidth()){
            NativeCompletedTurnHeader(vm,block,onRead)
            AnimatedVisibility(expanded,enter=disclosureEnter(),exit=disclosureExit()){Column(verticalArrangement=Arrangement.spacedBy(10.dp)){
                block.children.forEach{key(it.key){NativeTimelineBlock(vm,it,onQuestionOpen,onRead)}}
            }}
        }
    }else if(block.activities.isNotEmpty()){
        if(nativeIsReasoningGroup(block.activities))NativeReasoningOnlyBlock(vm,block,onRead)
        else NativeToolGroup(vm,block,onRead,inlineActivities)
    } else NativeMessage(vm,block,onQuestionOpen,onRead)
}
@Composable private fun NativeMessage(vm:NativeViewModel,block:NativeBlock,onQuestionOpen:(String)->Unit,onRead:()->Unit={}){
    val event=block.event
    val approvalResult by remember(vm,event.threadId,event.approvalId){derivedStateOf{vm.state.approvalResults[nativeApprovalKey(event.threadId,event.approvalId)].orEmpty()}}
    if(event.type=="user.message")NativeUserMessage(vm,event)
    else if(event.type=="approval.requested"&&nativeParentQuestion(event)){
        val question=org.json.JSONObject(event.detail).getJSONArray("questions").getJSONObject(0).getString("question").removePrefix("[ask_parent] ")
        Text("请示父会话 · $question",Modifier.padding(horizontal=8.dp,vertical=9.dp),fontSize=13.sp,color=Muted,maxLines=3,overflow=TextOverflow.Ellipsis)
    }
    else if(event.type=="approval.requested"&&event.approvalType=="question"){
        val question=runCatching{org.json.JSONObject(event.detail).getJSONArray("questions").getJSONObject(0).getString("question")}.getOrDefault("需要你的回答")
        val pending by remember(vm,event.approvalId){derivedStateOf{event.approvalId !in vm.state.approvals&&vm.state.pendingApprovals.any{it.approvalId==event.approvalId}}}
        Row(Modifier.fillMaxWidth().clip(Radius.Card).clickable(enabled=pending,onClick={onQuestionOpen(event.approvalId)}).padding(horizontal=8.dp,vertical=9.dp),verticalAlignment=Alignment.CenterVertically){ModernIcon(R.drawable.ic_lucide_circle_question_mark,null,Modifier.size(17.dp),Muted);Text(if(pending)question else "已回答 · $question",Modifier.weight(1f).padding(start=9.dp),fontSize=13.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis);if(pending)ModernIcon(R.drawable.ic_lucide_chevron_right,null,Modifier.size(17.dp),Muted)}
    }
    else if(event.type=="context.compaction"){
        var expanded by vm.timelineDisclosure(event.threadId,"compaction",block.key,false)
        val summary=event.text.ifBlank{event.detail}
        Column(Modifier.fillMaxWidth()){
            Row(Modifier.fillMaxWidth().heightIn(min=40.dp).clip(Radius.Card).clickable(enabled=summary.isNotBlank()){expanded=!expanded;if(expanded)onRead()}.padding(horizontal=6.dp,vertical=8.dp).testTag("contextCompaction"),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_minimize_2,null,Modifier.size(15.dp),Muted)
                StatusPulseText(when(event.status){"running"->"正在压缩上下文";"cancelled"->"压缩已中止";"error"->"压缩失败";else->"上下文已自动压缩"},event.status=="running",Modifier.weight(1f).padding(start=7.dp))
                if(summary.isNotBlank())ModernIcon(if(expanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_right,null,Modifier.size(17.dp),Muted)
            }
            AnimatedVisibility(expanded&&summary.isNotBlank(),enter=disclosureEnter(),exit=disclosureExit()){
                Surface(Modifier.fillMaxWidth().padding(top=2.dp,bottom=4.dp),shape=Radius.Field,color=Wash){Column(Modifier.padding(12.dp).testTag("contextCompactionSummary")){NativeMarkdown(summary)}}
            }
        }
    }
    else if(event.type=="queue.updated"){
        // Pi's native queue: what is waiting and whether it is a steer or a
        // follow-up. It is state, so it renders as one quiet row, not a card.
        val rows=listOfNotNull(
            event.steering.takeIf{it.isNotEmpty()}?.let{"引导 ${it.size} 条：${it.joinToString("、"){row->row.text.take(24)}}"},
            event.followUp.takeIf{it.isNotEmpty()}?.let{"排队 ${it.size} 条：${it.joinToString("、"){row->row.text.take(24)}}"},
        )
        Row(Modifier.fillMaxWidth().padding(horizontal=6.dp,vertical=6.dp).testTag("nativeQueue"),verticalAlignment=Alignment.CenterVertically){
            ModernIcon(R.drawable.ic_lucide_list_todo,null,Modifier.size(15.dp),Muted)
            Text(if(rows.isEmpty())"原生队列为空" else rows.joinToString(" · "),Modifier.weight(1f).padding(start=7.dp),fontSize=12.sp,color=Muted,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
    }
    else if(event.type=="thinking.level"){
        Row(Modifier.fillMaxWidth().padding(horizontal=6.dp,vertical=6.dp).testTag("thinkingLevel"),verticalAlignment=Alignment.CenterVertically){
            ModernIcon(R.drawable.ic_lucide_brain,null,Modifier.size(15.dp),Muted)
            Text("思考强度：${event.thinkingLevel.ifBlank{event.text}}",Modifier.weight(1f).padding(start=7.dp),fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
        }
    }
    else if(event.type=="model.changed"){
        // A switch is a separator between turns: a hairline with the two models,
        // not a paragraph. The old message.delta form merged into the reply text
        // and read as one run-on line. Same-model spelling variants collapse to
        // one catalog name; a real thinking-level change shows the level delta.
        val fromEffort=event.fromEffort.ifBlank{if(event.toEffort.isBlank())event.thinkingLevel else ""}
        val toEffort=event.toEffort.ifBlank{event.thinkingLevel}
        val sameModel=event.fromModel.isNotBlank()&&event.toModel.isNotBlank()&&nativeSameModelId(event.fromModel,event.toModel)
        val fromText=event.text.substringBefore("→").substringAfter("：").trim()
        val toText=event.text.substringAfter("→").trim()
        val from=if(sameModel)"" else nativeModelEventLabel(event.fromModel,vm.state.models,fromText)
        val to=nativeModelEventLabel(event.toModel,vm.state.models,toText)
        val effortChange=if(fromEffort.isNotBlank()&&toEffort.isNotBlank()&&fromEffort!=toEffort)"${effortName(fromEffort)} → ${effortName(toEffort)}" else ""
        val show=if(sameModel)effortChange.isNotBlank() else from.isNotBlank()||to.isNotBlank()
        if(show)Row(Modifier.fillMaxWidth().padding(vertical=10.dp).testTag("modelChanged"),verticalAlignment=Alignment.CenterVertically){
            Box(Modifier.weight(1f).height(1.dp).background(GlassEdge))
            Row(Modifier.padding(horizontal=10.dp),verticalAlignment=Alignment.CenterVertically){
                if(from.isNotBlank()){
                    NativeModelBrandMark(nativeCompactModelLabel(NativeModel(event.fromModel,from,emptyList(),"")),15.dp,Muted)
                    Text(from,Modifier.padding(start=5.dp),fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    ModernIcon(R.drawable.ic_lucide_arrow_right,null,Modifier.padding(horizontal=5.dp).size(13.dp),Muted)
                }
                if(to.isNotBlank()){
                    NativeModelBrandMark(nativeCompactModelLabel(NativeModel(event.toModel,to,emptyList(),"")),15.dp,Muted)
                    Text(to,Modifier.padding(start=5.dp),fontSize=12.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                }
                if(effortChange.isNotBlank())Text(effortChange,Modifier.padding(start=5.dp),fontSize=11.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
            }
            Box(Modifier.weight(1f).height(1.dp).background(GlassEdge))
        }
    }
    else if(event.type=="huddle.message"||event.type=="subagent.resumed"||isNativeSubagentReceipt(event))NativeReceiptCard(event,vm,onRead)
    else if(event.type=="message.delta")Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        val answer=remember(event.text){nativeAnswerContent(event.text)}
        NativeRichText(vm,answer.text,event)
        if(block.copyable&&answer.text.isNotBlank()){
            val readOnly by remember(vm){derivedStateOf{vm.isReadOnly()}}
            NativeMessageActions(answer.text,copyText=block.copyText,onRetry=if(block.retryPrompt!=null&&!readOnly){ {vm.retryAnswer(block)} }else null,endedAt=block.endedAt,referenceContent=if(answer.hasMemoryReferences){{NativeMemoryReferenceAction(answer.memoryReferences)}}else null)
        }else{
            if(answer.hasMemoryReferences)NativeMemoryReferenceAction(answer.memoryReferences)
        }
    }
    else if(event.type=="run.ended")NativeEndTimeMenu(block.endedAt)
    else if(event.type=="turn.completed"&&(event.status=="error"||event.status=="failed")){
        // 服务端把失败原因放在 text 上；没有它时聊天看起来像回复莫名停住。
        var expanded by vm.timelineDisclosure(event.threadId,"event",event.eventId.ifBlank{"failed-turn:"+event.createdAt},true)
        Column(Modifier.fillMaxWidth()){
            Row(Modifier.fillMaxWidth().heightIn(min=36.dp).clip(Radius.Card).clickable{expanded=!expanded;if(expanded)onRead()}.padding(horizontal=6.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(R.drawable.ic_lucide_circle_alert,null,Modifier.size(17.dp),AppColor.StatusError)
                Text("本轮失败",Modifier.weight(1f).padding(start=9.dp),fontSize=13.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                ModernIcon(if(expanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_right,null,Modifier.size(17.dp),Muted)
            }
            AnimatedVisibility(expanded,enter=disclosureEnter(),exit=disclosureExit()){Surface(Modifier.fillMaxWidth().padding(top=2.dp,bottom=4.dp),shape=Radius.Field,color=Wash){Column(Modifier.padding(12.dp)){Text(event.text.ifBlank{event.detail},fontSize=12.sp)}}}
        }
    }
    else {
        var expanded by vm.timelineDisclosure(event.threadId,"event",event.eventId.ifBlank{event.itemId+event.type},event.type=="error"&&!event.willRetry||event.type=="approval.requested")
        // 无标题、无正文、无交互内容的事件是纯噪音（展开后是一张空卡）：
        // 任何类型只要什么都说明不了就不渲染。
        val eventBody=event.text.ifBlank{event.detail.ifBlank{event.command.ifBlank{event.diff}}}
        val eventLabel=event.title.ifBlank{when(event.type){"reasoning.summary"->"思考摘要";"plan.updated"->"任务计划";"approval.requested"->"需要确认";"file.changed","diff.updated"->"文件改动";"error"->"执行失败";else->"运行提示"}}
        val dropEvent=eventLabel=="运行提示"&&eventBody.isBlank()&&event.type!="approval.requested"
        if(dropEvent)Column(Modifier.fillMaxWidth()){Spacer(Modifier.height(0.dp))} else Column(Modifier.fillMaxWidth()){
            val label=event.title.ifBlank{when(event.type){"reasoning.summary"->"思考摘要";"plan.updated"->"任务计划";"approval.requested"->"需要确认";"file.changed","diff.updated"->"文件改动";"error"->"执行失败";else->"运行提示"}}
            Row(Modifier.fillMaxWidth().heightIn(min=36.dp).clip(Radius.Card).clickable{expanded=!expanded;if(expanded)onRead()}.padding(horizontal=6.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically){
                ModernIcon(when(event.type){"file.changed","diff.updated"->R.drawable.ic_lucide_file_diff;"plan.updated"->R.drawable.ic_lucide_list_todo;"error"->R.drawable.ic_lucide_circle_alert;"approval.requested"->R.drawable.ic_lucide_shield_check;else->R.drawable.ic_lucide_info},null,Modifier.size(17.dp),Muted)
                Text(label,Modifier.weight(1f).padding(start=9.dp),fontSize=13.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
                if(event.type=="approval.requested")Text(nativeApprovalResultLabel(approvalResult,event.approvalId in vm.state.approvals,vm.state.pendingApprovals.any{it.approvalId==event.approvalId}),Modifier.padding(horizontal=8.dp).testTag("approvalResult:${event.approvalId}"),fontSize=12.sp,color=when(approvalResult){"accepted"->AppColor.StatusOk;"declined"->AppColor.StatusError;else->Muted})
                ModernIcon(if(expanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_right,null,Modifier.size(17.dp),Muted)
            }
            AnimatedVisibility(expanded,enter=disclosureEnter(),exit=disclosureExit()){Surface(Modifier.fillMaxWidth().padding(top=2.dp,bottom=4.dp),shape=Radius.Field,color=Wash){Column(Modifier.padding(12.dp)){if(event.type=="error"){NativeErrorDetail(event);if((block.retryPrompt!=null||(block.retryFailure&&vm.state.threads.find{it.id==vm.state.threadId}?.goal?.status in setOf("active","paused","blocked")))&&vm.state.harness=="codex"&&!vm.isReadOnly())TextButton(onClick={vm.retryAnswer(block)},enabled=vm.state.connected&&!vm.state.running&&!vm.state.sending&&!vm.currentWorkBusy(),modifier=Modifier.testTag("retryTurn")){Text("重试")}} else NativeMarkdown(event.text.ifBlank{event.detail.ifBlank{event.command.ifBlank{event.diff}}});if(event.type=="approval.requested"&&approvalResult.isEmpty()&&event.approvalId.isNotBlank()&&event.approvalId !in vm.state.approvals&&vm.state.pendingApprovals.any{it.approvalId==event.approvalId}){val msgHaptics=rememberHaptics();Row{TextButton(enabled=!vm.currentWorkBusy(),onClick={msgHaptics.longPress();vm.approve(event.approvalId,false)}){Text("拒绝")};ApprovalButton(enabled=!vm.currentWorkBusy(),onClick={msgHaptics.longPress();vm.approve(event.approvalId,true)}){Text("允许")}}}}}}
        }
    }
}
@Composable private fun NativeUserMessage(vm:NativeViewModel,event:ChatEvent){
    nativeScheduledMessage(event)?.let{NativeScheduledTrigger(vm,event,it);return}
    var menu by remember(event.eventId){mutableStateOf(false)}
    var errorExpanded by remember(event.eventId){mutableStateOf(false)}
    var confirmSendNow by remember(event.eventId){mutableStateOf(false)}
    // 发送出去的长消息默认只展示前几行，展开/收起按条记忆（长按菜单不受影响）。
    val longText=remember(event.text){event.text.length>600||event.text.count{it=='\n'}>10}
    var textExpanded by remember(event.eventId){mutableStateOf(false)}
    val clipboard=LocalClipboardManager.current
    val context=LocalContext.current
    val haptics=rememberHaptics()
    val deliveryFlag=when{
        event.steer->if(nativeThreadAgent(event.threadId)=="zcode")"已并入当前回复" else "已引导"
        event.status=="queued"->"已排队"
        event.status=="queue.cancelled"->"已取消发送"
        event.status=="queue.failed"->"发送失败"
        else->""
    }
    val canEdit by remember(vm,event){derivedStateOf{vm.messageEditTurn(event).isNotBlank()}}
    val canSendNow by remember(vm,event){derivedStateOf{
        event.status=="queued"&&event.canSendNow&&event.requestId.isNotBlank()&&event.threadId==vm.state.threadId&&!vm.isReadOnly()
    }}
    if(canSendNow&&confirmSendNow)NativeAlertDialog(
        onDismissRequest={confirmSendNow=false},
        title={Text("结束当前回复并发送？")},
        confirmButton={TextButton(onClick={confirmSendNow=false;vm.sendQueuedZcodeNow(event)}){Text("立即发送")}},
        dismissButton={TextButton(onClick={confirmSendNow=false}){Text("取消")}}
    )
    val imageEndpoints=buildList {
        event.images.forEach{add("/api/uploads/images/${it.id}")}
        event.attachments.forEachIndexed{index,file->
            val filename=file.path.substringAfterLast('/').substringAfterLast('\\')
            // AGY Desktop mirrors the upload under the same ID in its media
            // cache. Older conversation snapshots can still carry both entries.
            val mirroredUpload=event.eventId.startsWith("agy-dt-")&&event.images.any{it.id.equals(filename,ignoreCase=true)}
            if(!mirroredUpload&&filename.substringAfterLast('.').lowercase() in listOf("png","jpg","jpeg","gif","webp")){
                add(file.url.takeIf{it.startsWith("/api/")||it.startsWith("/raw/")}
                    ?:runCatching{nativeFileEndpointForPath(vm.state,file.path)}.getOrNull()
                    ?:if(event.eventId.startsWith("history:"))"/api/threads/${android.net.Uri.encode(event.threadId)}/history-image?eventId=${android.net.Uri.encode(event.eventId)}&index=$index" else "missing-image:${file.name}")
            }
        }
    }
    val otherAttachments=event.attachments.filterNot{it.path.substringAfterLast('.').lowercase() in listOf("png","jpg","jpeg","gif","webp")}
    Column(Modifier.fillMaxWidth(),horizontalAlignment=Alignment.End){
        event.messageSource?.let{source->NativeMessageSourceLabel(vm,source)}
        Box(Modifier.align(Alignment.End)){
        Column(horizontalAlignment=Alignment.End){
        if(imageEndpoints.isNotEmpty())Box(Modifier.combinedClickable(
            interactionSource=remember{MutableInteractionSource()},indication=null,
            onClick={},onLongClick={haptics.longPress();menu=true}
        )){NativeImageGallery(vm,imageEndpoints)}
        if(deliveryFlag.isNotBlank()){
            if(canSendNow)Row(verticalAlignment=Alignment.CenterVertically){
                Text(deliveryFlag,Modifier.testTag("messageDeliveryFlag"),fontSize=11.sp,color=Muted)
                val operation by remember(vm){derivedStateOf{vm.queuedOperationId()}}
                val connected by remember(vm){derivedStateOf{vm.state.connected}}
                TextButton(
                    onClick={if(vm.state.running)confirmSendNow=true else vm.sendQueuedZcodeNow(event)},
                    enabled=connected&&operation.isEmpty(),
                    contentPadding=PaddingValues(horizontal=8.dp),
                    modifier=Modifier.testTag("queuedSendNow")
                ){Text(if(operation==event.requestId)"发送中" else "立即发送",fontSize=12.sp)}
            }else Text(deliveryFlag,Modifier.padding(bottom=4.dp).testTag("messageDeliveryFlag"),fontSize=11.sp,color=Muted)
        }
        if(event.text.isNotBlank()||event.uploads.isNotEmpty()||otherAttachments.isNotEmpty())OutgoingBubble(Modifier.semantics{
            customActions=listOf(
                CustomAccessibilityAction("复制消息"){clipboard.setText(AnnotatedString(event.text));true},
                CustomAccessibilityAction("消息操作"){menu=true;true}
            )+if(canEdit)listOf(CustomAccessibilityAction("编辑消息"){vm.editMessage(event);true})else emptyList()
        }.combinedClickable(onClick={if(longText)textExpanded=true},onLongClickLabel="消息操作",onLongClick={haptics.longPress();menu=true})) {
                event.uploads.forEach{file->
                    Surface(shape=Radius.Card,color=MaterialTheme.colors.surface,modifier=Modifier.clip(Radius.Card).clickable{vm.openUpload(file)}){
                        Row(Modifier.padding(8.dp),verticalAlignment=Alignment.CenterVertically){
                            ModernIcon(if(file.mime.startsWith("video/"))R.drawable.ic_lucide_video else R.drawable.ic_lucide_file_text,null,Modifier.size(18.dp))
                            Text(file.name,Modifier.widthIn(max=220.dp).padding(start=8.dp),maxLines=2,overflow=TextOverflow.Ellipsis,fontSize=13.sp)
                        }
                    }
                }
                otherAttachments.forEach{file->TextButton(onClick={vm.openOutput(nativeFilePathHref(file.path))}){Text(file.name,maxLines=2,overflow=TextOverflow.Ellipsis)}}
                if(event.questionReplies.isNotEmpty())event.questionReplies.forEach{reply->
                    Row(Modifier.fillMaxWidth().padding(bottom=8.dp).testTag("replyQuestion").height(IntrinsicSize.Min)){
                        Box(Modifier.width(2.dp).fillMaxHeight().background(Muted.copy(alpha=0.45f)))
                        Text(reply.question,Modifier.padding(start=9.dp),fontSize=13.sp,lineHeight=20.sp,color=Muted)
                    }
                    Text(reply.answer,Modifier.padding(bottom=if(reply==event.questionReplies.last())0.dp else 12.dp),fontSize=16.sp,lineHeight=25.sp)
                } else if(event.text.isNotBlank()){
                    // 长文本气泡折叠：超长默认 6 行省略，点文字或"展开全文"看全文。
                    if(longText&&!textExpanded){
                        Text(event.text,fontSize=16.sp,lineHeight=25.sp,maxLines=6,overflow=TextOverflow.Ellipsis)
                        TextButton(onClick={textExpanded=true},contentPadding=PaddingValues(horizontal=4.dp),modifier=Modifier.heightIn(min=28.dp)){Text("展开全文",fontSize=12.sp,color=Muted)}
                    }else{
                        Text(event.text,fontSize=16.sp,lineHeight=25.sp)
                        if(longText)TextButton(onClick={textExpanded=false},contentPadding=PaddingValues(horizontal=4.dp),modifier=Modifier.heightIn(min=28.dp)){Text("收起",fontSize=12.sp,color=Muted)}
                    }
                }
        }
        }
        ModernDropdown(menu,{menu=false},192.dp,edgeMargin=20.dp,placement=NativePopupPlacement.ADJACENT){
            if(event.status !in setOf("queued","queue.cancelled","queue.failed","send.failed")){
                nativeMessageTime(event.createdAt).takeIf{it.isNotBlank()}?.let{
                    Text("发送于 $it",Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=10.dp),fontSize=12.sp,lineHeight=18.sp,color=Muted)
                    Divider(color=Ink.copy(alpha=0.08f))
                }
            }
            PopupMenuRow(R.drawable.ic_lucide_copy,"复制",compact=true){clipboard.setText(AnnotatedString(event.text));menu=false}
            if(canEdit)PopupMenuRow(R.drawable.ic_lucide_square_pen,"编辑",compact=true){vm.editMessage(event);menu=false}
            if(vm.state.harness=="codex"&&"thread-fork" in vm.state.capabilities&&event.turnId.isNotBlank()&&vm.state.events.any{it.type=="turn.completed"&&it.turnId==event.turnId})PopupMenuRow(R.drawable.ic_lucide_git_branch,"从此轮创建分支",compact=true){menu=false;vm.forkConversation(event.turnId)}
            PopupMenuRow(R.drawable.ic_lucide_square_pen,"再次使用",compact=true){vm.reuseMessage(event);menu=false}
            PopupMenuRow(R.drawable.ic_lucide_share_2,"分享",compact=true){menu=false;context.startActivity(android.content.Intent.createChooser(android.content.Intent(android.content.Intent.ACTION_SEND).apply{type="text/plain";putExtra(android.content.Intent.EXTRA_TEXT,event.text)},"分享消息"))}
        }
        }
        if(event.status=="send.failed")Row(Modifier.testTag("failedSend").padding(top=4.dp),verticalAlignment=Alignment.CenterVertically){
            Text(event.detail,Modifier.weight(1f).nativeChatTextClick{errorExpanded=!errorExpanded},fontSize=12.sp,color=MaterialTheme.colors.error,maxLines=if(errorExpanded)Int.MAX_VALUE else 2,overflow=TextOverflow.Ellipsis)
            val canRetry by remember(vm){derivedStateOf{vm.state.connected&&!vm.state.sending}}
            TextButton(onClick={vm.retryFailedMessage(event.requestId)},enabled=canRetry){Text("重试",fontSize=12.sp)}
            IconButton(onClick={vm.discardFailedMessage(event.requestId)},modifier=Modifier.size(48.dp)){ModernIcon(R.drawable.ic_lucide_x,"移除待发消息",Modifier.size(16.dp),Muted)}
        }
    }
}
@Composable private fun NativeMemoryReferenceAction(references:List<NativeMemoryReference>,modifier:Modifier=Modifier){
    var open by remember{mutableStateOf(false)}
    Box(modifier){
        IconButton(onClick={open=true},modifier=Modifier.size(48.dp)){
            ModernIcon(R.drawable.ic_lucide_brain,"查看记忆引用",Modifier.size(18.dp),Muted)
        }
        if(open)CompactForm("参考的记忆",{open=false}){
            if(references.isEmpty())Text("这条回复未提供具体引用来源。",fontSize=14.sp,lineHeight=22.sp,color=Muted)
            references.forEachIndexed{index,reference->
                if(index>0)Divider(Modifier.padding(vertical=12.dp),color=Ink.copy(alpha=0.08f))
                if(reference.note.isNotBlank())Text(reference.note,fontSize=14.sp,lineHeight=22.sp)
                Text("${reference.source} · 第 ${reference.lines} 行",Modifier.padding(top=4.dp),fontSize=12.sp,lineHeight=18.sp,color=Muted)
            }
        }
    }
}
@Composable private fun NativeSidebarFilterMenu(filter:NativeThreadFilter,drawerOpen:Boolean,onSelect:(NativeThreadFilter)->Unit){
    var expanded by remember(drawerOpen){mutableStateOf(false)}
    val active=filter!=NativeThreadFilter.ALL
    Box{
        Row(Modifier.heightIn(min=48.dp).widthIn(min=48.dp).clip(Radius.Button).background(if(active)Wash else Color.Transparent)
            .testTag("threadFilterMenu").semantics{contentDescription="筛选会话，当前${filter.label}"}
            .clickable(role=Role.Button){expanded=!expanded}.padding(horizontal=12.dp),
            verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.Center){
            if(active){
                Text(filter.label,fontSize=12.sp,color=Ink)
                ModernIcon(R.drawable.ic_lucide_chevron_down,null,Modifier.padding(start=4.dp).size(14.dp),Muted)
            }else ModernIcon(R.drawable.ic_filter_funnel,null,Modifier.size(20.dp),Muted)
        }
        ModernDropdown(expanded,{expanded=false},160.dp){Column(Modifier.padding(6.dp)){
            NativeThreadFilter.entries.forEach{option->
                val selected=filter==option
                Row(Modifier.fillMaxWidth().heightIn(min=48.dp).clip(Radius.MenuItem).testTag("threadFilter:${option.wire}")
                    .semantics{this.selected=selected}.clickable(role=Role.RadioButton){expanded=false;onSelect(option)}
                    .padding(horizontal=12.dp),verticalAlignment=Alignment.CenterVertically){
                    Text(option.label,Modifier.weight(1f),fontSize=14.sp,color=Ink)
                    if(selected)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(18.dp))
                }
            }
        }}
    }
}
@Composable private fun NativeMessageActions(text:String,user:Boolean=false,copyText:String="",onRetry:(()->Unit)?=null,endedAt:String="",referenceContent:(@Composable ()->Unit)?=null){
    val copiedContent=copyText.ifBlank{text}
    if(copiedContent.isBlank())return
    val clipboard=LocalClipboardManager.current
    val context=LocalContext.current
    val haptics=rememberHaptics()
    var copied by remember(copiedContent){mutableStateOf(false)}
    var menu by remember(copiedContent){mutableStateOf(false)}
    val selectAcross=LocalNativeTextSelection.current
    LaunchedEffect(copied){if(copied){delay(1800);copied=false}}
    Row(verticalAlignment=Alignment.CenterVertically) {
        IconButton(onClick={clipboard.setText(AnnotatedString(copiedContent));haptics.keyTap();copied=true},modifier=Modifier.size(48.dp)){
            ModernIcon(if(copied)R.drawable.ic_lucide_check else R.drawable.ic_lucide_copy,if(copied)"已复制" else if(user)"复制消息" else "复制回复",Modifier.size(18.dp),Muted)
        }
        referenceContent?.invoke()
        if(!user)Box{
            IconButton(onClick={menu=!menu},modifier=Modifier.size(48.dp)){
                ModernIcon(if(menu)R.drawable.ic_lucide_x else R.drawable.ic_lucide_ellipsis,if(menu)"关闭回复菜单" else "回复菜单",Modifier.size(18.dp),Muted)
            }
            ModernDropdown(menu,{menu=false},192.dp,edgeMargin=20.dp){
                nativeRunEndLabel(endedAt).takeIf{it.isNotBlank()}?.let{
                    Text("结束于 $it",Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=10.dp),fontSize=12.sp,lineHeight=18.sp,color=Muted)
                    Divider(color=Ink.copy(alpha=0.08f))
                }
                PopupMenuRow(R.drawable.ic_lucide_copy,"复制",compact=true){clipboard.setText(AnnotatedString(copiedContent));menu=false;copied=true}
                if(selectAcross!=null)PopupMenuRow(R.drawable.ic_lucide_scan_text,"整屏选文",compact=true){menu=false;selectAcross(text)}
                if(onRetry!=null)PopupMenuRow(R.drawable.ic_lucide_rotate_cw,"重试",compact=true){menu=false;onRetry()}
                PopupMenuRow(R.drawable.ic_lucide_share_2,"分享",compact=true){menu=false;context.startActivity(android.content.Intent.createChooser(android.content.Intent(android.content.Intent.ACTION_SEND).apply{type="text/plain";putExtra(android.content.Intent.EXTRA_TEXT,copiedContent)},"分享回复"))}
            }
        }
    }
}
@Composable internal fun StatusPulseText(text:String,running:Boolean,modifier:Modifier=Modifier){
    if(running)NativeRunningTitle(text,rememberNativeRunningPulse(true),modifier,fontSize=13.sp)
    else Text(text,modifier,fontSize=13.sp,color=Muted,maxLines=1,overflow=TextOverflow.Ellipsis)
}
// 一段只有思考的活动就是转写里的一行：有正文就直接显示，不再套一层可折叠标题。
// 组里一旦出现工具、审批或待回填的详情，仍走 NativeToolGroup 的既有折叠契约。
/**
 * 纯思考紧凑占位在回填前直接可见的摘要：服务端 activitySummary 是整组挑出的
 * 可读句，次选占位标题（组首思考的首行）。通用计数文案与孤立片段不算可见
 * 摘要；签名清空后没有可读文本时返回空——纯思考行宁可缺席，也不造文案。
 * 混合组（activityCount>0）不属于纯思考行，同样返回空。
 */
internal fun nativeCompactReasoningPreview(events:List<ChatEvent>):String{
    val placeholders=events.filter{it.activityGroupId.isNotBlank()}
    if(placeholders.isEmpty()||placeholders.any{it.activityCount>0})return ""
    for(event in placeholders){
        val summary=nativeActivityLabel(event.activitySummary)
        if(summary.isNotBlank()&&!nativeGenericActivitySummary.matches(summary)&&!isIsolatedAsciiWordFragment(summary))return summary
    }
    for(event in placeholders){
        val title=nativeActivityLabel(event.title)
        if(nativeReadableActivityTitle(title))return title
    }
    return ""
}
@Composable private fun rememberActivityRunning(vm:NativeViewModel,activities:List<ChatEvent>)=
    remember(vm,activities){derivedStateOf{
        val state=vm.state
        !state.loadingHistory&&nativeActivityRunning(activities,state.events,state.running)
    }}

@Composable private fun NativeReasoningOnlyBlock(vm:NativeViewModel,block:NativeBlock,onRead:()->Unit){
    val running by rememberActivityRunning(vm,block.activities)
    // 压缩组把整段思考折叠成一条事件，正文要展开组才回填；此处没有可点的标题，
    // 只能在这一行出现时就把组取回来。无组 ID 的普通思考直接带正文，不发请求。
    val grouped=remember(block.activities){block.activities.filter{it.activityGroupId.isNotBlank()}}
    val connected by remember(vm){derivedStateOf{vm.state.connected}}
    if(grouped.isNotEmpty()&&connected){
        LaunchedEffect(vm,grouped){vm.loadActivityGroups(grouped)}
    }
    // 仅签名、正文为空的思考不是可显示内容，连这一行也不生成。
    val entries=remember(block.activities,running){nativeActivityItemsWithFallback(block.activities,running){vm.fallbackActivityGroup(it)}}
        .filter{it.type=="reasoning.summary"&&(it.detail.isNotBlank()||it.deferred)}
    if(entries.isEmpty()){
        // 紧凑占位回填前先渲染服务端可见摘要的行（与回填后的思考行同结构、
        // 同行高），正文到达后在原位替换，不再整行闪现。没有可读摘要时
        // 维持缺席——仅签名思考不造占位文案。
        val preview=remember(block.activities){nativeCompactReasoningPreview(block.activities)}
        if(preview.isBlank())return
        Column(Modifier.fillMaxWidth().padding(vertical=6.dp).testTag("activityReasoningBody")){
            NativeReasoningBody(preview,onExpand=onRead)
            NativeEndTimeMenu(block.endedAt)
        }
        return
    }
    Column(Modifier.fillMaxWidth()){
        entries.forEach{entry->key(entry.key){NativeActivityDetail(vm,entry,block.event.threadId,block.key,inline=true,onRead=onRead)}}
        NativeEndTimeMenu(block.endedAt)
    }
}
@Composable private fun NativeToolGroup(vm:NativeViewModel,block:NativeBlock,onRead:()->Unit={},inlineDetails:Boolean=true){
    val threadAgent=remember(block.event.threadId){nativeThreadAgent(block.event.threadId)}
    val zcode=threadAgent=="zcode"
    var expanded by nativeActivityDisclosure(vm,block)
    val connected by remember(vm){derivedStateOf{vm.state.connected}}
    if(expanded&&connected){
        LaunchedEffect(vm,block.event.threadId,block.activities,vm.activityLoadEpoch){
            vm.loadActivityGroups(block.activities)
            // ZCode 的工具输入按事件 ID 单独加载，只在发起组请求时查找本组成员。
            if(!zcode)return@LaunchedEffect
            val groupIds=block.activities.mapNotNull{it.activityGroupId.takeIf(String::isNotBlank)}.toSet()
            if(groupIds.isEmpty())return@LaunchedEffect
            val ids=vm.state.events.asSequence().filter{event->
                event.threadId==block.event.threadId&&event.detailsDeferred&&event.activityGroupId in groupIds
            }.map{it.eventId}.distinct().toList()
            if(ids.isNotEmpty())vm.loadActivityDetails(block.event.threadId,ids)
        }
    }
    val failed=remember(block.activities){block.activities.any{it.status=="error"}}
    val running=!failed&&rememberActivityRunning(vm,block.activities).value
    val entries=remember(block.activities,expanded,inlineDetails,running){if(expanded&&inlineDetails)nativeActivityItemsWithFallback(block.activities,running){vm.fallbackActivityGroup(it)} else emptyList()}
    // ZCode uses the same count-style process summary as every other harness.
    // Naming operations here duplicated the expanded detail rows and forced the
    // group open, which poured the whole run into the transcript.
    val summary=remember(block.activities,running){nativeActivitySummary(block.activities,running)}
    Column(Modifier.fillMaxWidth()){
        // Report the interaction before flipping: at timeline level the flip
        // inserts/removes lazy rows, and the anchor must be captured from the
        // pre-toggle layout. Collapsing also moves rows, so both directions
        // stop tail following instead of only opening.
        NativeActivityHeader(summary,expanded,{onRead();expanded=!expanded},Modifier.testTag("activityGroupHeader"),running,endedAt=block.endedAt)
        if(expanded)NativeActivityLoadFeedback(vm,block.activities)
        if(inlineDetails)AnimatedVisibility(expanded,enter=disclosureEnter(),exit=disclosureExit()){Surface(Modifier.fillMaxWidth().padding(top=2.dp,bottom=4.dp),shape=Radius.Field,color=Color.Transparent){Column(Modifier.padding(vertical=2.dp),verticalArrangement=Arrangement.spacedBy(2.dp)){
            entries.forEach{entry->key(entry.key){NativeActivityDetail(vm,entry,block.event.threadId,block.key,inline=entries.size==1,onRead=onRead)}}
        }}}
    }
}
@Composable private fun NativeActivityLoadFeedback(vm:NativeViewModel,events:List<ChatEvent>){    // 已有旧版真实成员顶住展开行时不再显示加载行：该行只在限定窗口内存在，
    // 显示与消失都会推挤阅读位置；新版到达后原位替换即可。
    events.filter{it.activityGroupId.isNotBlank()&&vm.fallbackActivityGroup(it)==null}.forEach{event->
        if(event.activityGroupId in vm.state.activityLoading)Text("正在加载操作…",Modifier.padding(8.dp),fontSize=12.sp,color=Muted)
        vm.state.activityErrors[event.activityGroupId]?.let{message->TextButton(onClick={vm.loadActivityGroups(listOf(event))}){Text("加载失败，点击重试：$message",fontSize=12.sp)}}
    }
}
@Composable internal fun NativeActivityDetail(vm:NativeViewModel,entry:NativeActivityItem,threadId:String,groupKey:String,inline:Boolean=false,onRead:()->Unit){
    if(entry.type=="reasoning.summary"){
        val connected by remember(vm){derivedStateOf{vm.state.connected}}
        if(entry.deferred&&connected){
            LaunchedEffect(vm,threadId,entry.eventIds,vm.activityLoadEpoch){vm.loadActivityDetails(threadId,entry.eventIds)}
        }
        val body=remember(entry){entry.detail}
        // The thought row owns the 6dp gutter its icon and chevron align to, so this
        // wrapper must not add a second one: a reasoning step has to start on the
        // same vertical line as the tool steps around it.
        Column(Modifier.fillMaxWidth().padding(vertical=6.dp).testTag("activityReasoningBody")){
            // A thought is a line of the transcript, not a card: icon plus its own
            // text. Side chat reaches the same composable through
            // NativeProcessContent, so both surfaces read identically.
            if(body.isNotBlank())NativeReasoningBody(body,onExpand=onRead)
            if(entry.deferred){
                if(entry.eventIds.any{it in vm.state.activityLoading})Text("正在加载…",Modifier.padding(horizontal=6.dp),fontSize=12.sp,color=Muted)
                entry.eventIds.firstNotNullOfOrNull{vm.state.activityErrors[it]}?.let{message->
                    TextButton(onClick={vm.loadActivityDetails(threadId,entry.eventIds,retry=true)}){Text("加载失败，点击重试：$message",fontSize=12.sp)}
                }
            }
        }
        return
    }
    var detailOpen by vm.timelineDisclosure(threadId,"detail",entry.key)
    var changeOpen by remember{mutableStateOf(false)}
    val opened=inline||detailOpen||changeOpen
    val latestEntry by rememberUpdatedState(entry)
    val connected by remember(vm){derivedStateOf{vm.state.connected}}
    if(opened&&connected){
        LaunchedEffect(vm,threadId,vm.activityLoadEpoch){
            var first=true
            snapshotFlow{latestEntry.let{if(it.deferred)it.eventIds else emptyList()}}.collect{ids->
                if(ids.isNotEmpty()){vm.loadActivityDetails(threadId,ids,retry=first);first=false}
            }
        }
    }
    val arrowAngle=animateFloatAsState(if(detailOpen)90f else 0f,chevronMotion(),label="activity-detail-arrow")
    // Start from the view-model cache when this exact entry was prepared
    // before (scrolling out of the lazy cache used to discard the local
    // state and replay empty-to-full jumps). The keyed fingerprint keeps a
    // hydrated replacement entry from reusing the placeholder body.
    var preparedDetail by remember(threadId,entry.key){mutableStateOf(vm.cachedPreparedActivityDetail(threadId,entry))}
    LaunchedEffect(entry,opened){
        if(opened)preparedDetail=withContext(Dispatchers.Default){vm.preparedActivityDetail(threadId,entry)}
    }
    if(inline){
        // Animate the first async arrival instead of popping from zero to the
        // full body height in one frame inside the lazy item.
        AnimatedVisibility(preparedDetail!=null,enter=disclosureEnter(),exit=disclosureExit()){
            preparedDetail?.let{NativeProcessContent(it,threadId,vm)}
        }
        if(entry.deferred){
            if(entry.eventIds.any{it in vm.state.activityLoading})Text("正在加载…",Modifier.padding(8.dp),fontSize=12.sp,color=Muted)
            entry.eventIds.firstNotNullOfOrNull{vm.state.activityErrors[it]}?.let{message->
                TextButton(onClick={vm.loadActivityDetails(threadId,entry.eventIds)}){Text("加载失败，点击重试：$message",fontSize=12.sp)}
            }
        }
        return
    }
    // Classify output-dependent patches with the opened body, never in row composition.
    val activeDetail=preparedDetail
    val isChange=entry.knownChange||activeDetail?.isChange==true
    // A deferred tool can become a patch only after its body arrives. Preserve
    // the user's first open intent instead of leaving the now-change row blank.
    val changeRequested=changeOpen||detailOpen&&isChange
    val detailText=activeDetail?.text.orEmpty()
    val headline=remember(entry){nativeActivityRowHeadline(entry)}
    Column(Modifier.testTag("activityDetail")){
        Row(Modifier.fillMaxWidth().then(if(isChange)Modifier.testTag("activityChange") else Modifier).heightIn(min=34.dp).clip(Radius.Inset).clickable(enabled=entry.hasDetails||entry.files.isNotEmpty()||entry.deferred){onRead();if(isChange)changeOpen=true else detailOpen=!detailOpen}.padding(horizontal=6.dp,vertical=5.dp),verticalAlignment=Alignment.CenterVertically){
            ModernIcon(nativeToolIconRes(entry.variant,entry.type),null,Modifier.size(16.dp),Muted)
            Text(headline.title,Modifier.weight(1f).padding(start=8.dp),fontSize=13.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
            if(headline.added!=null||headline.removed!=null){
                Row(Modifier.padding(start=6.dp),horizontalArrangement=Arrangement.spacedBy(5.dp),verticalAlignment=Alignment.CenterVertically){
                    headline.added?.takeIf{it>0||(headline.removed?:0)==0}?.let{Text("+$it",fontSize=11.sp,fontFamily=FontFamily.Monospace,color=AppColor.StatusOk)}
                    headline.removed?.takeIf{it>0}?.let{Text("-$it",fontSize=11.sp,fontFamily=FontFamily.Monospace,color=AppColor.StatusError)}
                }
            }
            val subagentReturn=entry.variant==NativeToolVariant.AGENT||entry.sourceEvents.any{it.itemId.startsWith("subagent-notification:")||nativeIsSubagentReceiptEvent(it)}
            val status=when(entry.status){
                "stopped","interrupted","cancelled"->"已停止"
                "queued","pending","preparing"->"准备中"
                "ok","completed","success"->if(subagentReturn)"已返回" else ""
                "error","failed"->if(subagentReturn)"执行失败" else ""
                else->""
            }
            if(status.isNotBlank())Text(status,Modifier.padding(horizontal=6.dp),fontSize=12.sp,color=when(entry.status){
                "error","failed"->if(subagentReturn)AppColor.StatusError else Muted
                "stopped","interrupted","cancelled"->Muted
                else->if(subagentReturn)Accent else Muted
            })
            if(entry.hasDetails||entry.files.isNotEmpty()||entry.deferred)ModernIcon(R.drawable.ic_lucide_chevron_right,null,Modifier.size(16.dp).graphicsLayer{rotationZ=if(isChange)0f else arrowAngle.value},Muted)
        }
        if((detailOpen||changeOpen)&&entry.deferred){
            if(entry.eventIds.any{it in vm.state.activityLoading})Text("正在加载…",Modifier.padding(8.dp),fontSize=12.sp,color=Muted)
            entry.eventIds.firstNotNullOfOrNull{vm.state.activityErrors[it]}?.let{message->TextButton(onClick={vm.loadActivityDetails(threadId,entry.eventIds)}){Text("加载失败，点击重试：$message",fontSize=12.sp)}}
        }
        AnimatedVisibility(!isChange&&detailOpen&&(detailText.isNotBlank()||entry.hasDetails),enter=disclosureEnter(),exit=disclosureExit()){
            activeDetail?.let{NativeProcessContent(it,threadId,vm)}
        }
    }
    if(changeRequested&&!entry.deferred)NativeActivityChangeSheet(headline.title,activeDetail,threadId,vm){changeOpen=false;detailOpen=false}
}
@Composable private fun NativeQuestions(vm:NativeViewModel,event:ChatEvent){
    val questions=remember(event.detail){runCatching{val a=org.json.JSONObject(event.detail).getJSONArray("questions");(0 until a.length()).map{a.getJSONObject(it)}}.getOrDefault(emptyList())}
    val draftKey=vm.questionDraftKey(event.threadId,event.approvalId)
    val answers=vm.questionDraft(draftKey)
    val resolved by remember(vm,event.approvalId){derivedStateOf{event.approvalId in vm.state.approvals}}
    val busy by remember(vm,draftKey){derivedStateOf{vm.questionSubmitting(draftKey)}}
    NativeQuestionForm(questions,answers,resolved,busy,{id,value->vm.editQuestionDraft(draftKey,id,value)}){vm.answerQuestions(event.approvalId,it)}
}

@Composable internal fun NativeQuestionForm(
    questions:List<org.json.JSONObject>,answers:Map<String,String>,resolved:Boolean,busy:Boolean,
    onAnswer:(String,String)->Unit,onSubmit:(Map<String,String>)->Unit,
){
    val focus=androidx.compose.ui.platform.LocalFocusManager.current
    val values=remember(questions,answers){
        questions.associate{q->val id=q.getString("id");id to (answers[id]?:q.optString("initial"))}
    }
    Column(Modifier.fillMaxWidth().clip(Radius.Button).background(Wash).padding(16.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
        if(resolved)Text("问题已处理",fontWeight=FontWeight.Medium)
        questions.forEach{q->
            val id=q.getString("id")
            val value=values.getValue(id)
            Text(q.getString("question"),fontSize=16.sp)
            if(!resolved){
                val options=q.optJSONArray("options")
                if(options!=null)for(i in 0 until options.length()){
                    val option=options.getJSONObject(i)
                    val label=option.getString("label")
                    OutlinedButton(onClick={focus.clearFocus();onAnswer(id,label)},enabled=!busy,
                        modifier=Modifier.fillMaxWidth().semantics{selected=value==label}){
                        if(value==label)ModernIcon(R.drawable.ic_lucide_check,null,Modifier.size(18.dp))
                        Column(Modifier.weight(1f)){
                            Text(label)
                            val description=option.optString("description")
                            if(description.isNotBlank())Text(description,fontSize=12.sp,color=Muted)
                        }
                    }
                }
                val multiline=q.optBoolean("multiline")
                val secret=q.optBoolean("isSecret")
                val placeholder=q.optString("placeholder").ifBlank{"输入你的回答"}
                BasicTextField(value,{onAnswer(id,it)},enabled=!busy,
                    modifier=Modifier.testTag("questionAnswer:$id").semantics{contentDescription=q.getString("question")}
                        .fillMaxWidth().heightIn(min=if(multiline)120.dp else 48.dp).background(MaterialTheme.colors.surface,Radius.Inset).padding(12.dp),
                    textStyle=TextStyle(color=Ink,fontSize=16.sp),singleLine=!multiline,
                    keyboardOptions=if(secret)KeyboardOptions(keyboardType=androidx.compose.ui.text.input.KeyboardType.Password,autoCorrect=false) else KeyboardOptions.Default,
                    visualTransformation=if(secret)androidx.compose.ui.text.input.PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
                    decorationBox={inner->if(value.isEmpty())Text(placeholder,color=Muted);inner()})
            }
        }
        if(!resolved)Button(onClick={focus.clearFocus();onSubmit(values)},enabled=!busy&&values.isNotEmpty()&&values.values.none{it.isBlank()}){Text(if(busy)"提交中…" else "提交回答")}
    }
}

@Composable internal fun NativePairingSheet(vm:NativeViewModel,onRemoteDesktop: (()->Unit)?=null,initialSettingsExpanded:Boolean=false,close:()->Unit){
    val context=LocalContext.current
    val state=vm.state
    var address by remember{mutableStateOf(state.address)}
    var publicUrl by remember{mutableStateOf(state.publicUrl)}
    var remotePassword by remember{mutableStateOf(state.remotePassword)}
    var certificate by remember{mutableStateOf(state.certificateSha256)}
    var code by remember{mutableStateOf("")}
    var scanError by remember{mutableStateOf("")}
    var scannerOpen by rememberSaveable{mutableStateOf(false)}
    val cameraPermission=rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()){granted->
        if(granted)scannerOpen=true else scanError="请在系统设置中允许相机权限后扫码"
    }
    var connectionError by remember{mutableStateOf("")}
    var manualExpanded by rememberSaveable{mutableStateOf(false)}
    var settingsExpanded by rememberSaveable{mutableStateOf(initialSettingsExpanded)}
    var routeHint by remember{mutableStateOf("")}
    var legacyOpen by remember{mutableStateOf(false)}
    val legacy=remember(vm,state.recoveryVersion){vm.unassignedMessages()}
    val clipboard=LocalClipboardManager.current
    fun openScanner(){
        scanError=""
        if(androidx.core.content.ContextCompat.checkSelfPermission(context,android.Manifest.permission.CAMERA)==android.content.pm.PackageManager.PERMISSION_GRANTED)scannerOpen=true
        else cameraPermission.launch(android.Manifest.permission.CAMERA)
    }
    fun saveAndConnect(){
        if(vm.connect(address,code=code,publicUrl=publicUrl,remotePassword=remotePassword,certificateSha256=certificate))close()
        else connectionError=vm.state.error
    }
    fun selectRoute(route:ConnectionRoute){
        routeHint=""
        if(route==ConnectionRoute.PUBLIC&&!(publicUrl.isNotBlank()&&remotePassword.isNotBlank())){
            settingsExpanded=true;routeHint="请先在连接设置中填写公网地址和密码";return
        }
        vm.connectRoute(route)
    }
    if(legacyOpen){
        NativeLegacyMessagesSheet(legacy,{clipboard.setText(AnnotatedString(it))}){legacyOpen=false}
        return
    }
    val paired=vm.hasSavedPairing()
    val host=remember(state.address,state.activeAddress){
        val raw=state.address.ifBlank{state.activeAddress}
        (runCatching{java.net.URI(raw).host}.getOrNull()?:runCatching{java.net.URI("https://$raw").host}.getOrNull()).orEmpty().ifBlank{"电脑"}
    }
    if(scannerOpen)NativePairScanner(onResult={value->
        scannerOpen=false
        val link=parseNativePairLink(value)
        if(link==null)scanError="这不是有效的电脑配对码"
        else {scanError="";connectionError="";address=link.address;publicUrl=link.publicUrl;certificate=link.certificateSha256;code=link.code;manualExpanded=true;settingsExpanded=true}
    },onError={message->scannerOpen=false;scanError=message},onClose={scannerOpen=false})
    NativeManagementPage("连接电脑","",close,modifier=Modifier.testTag("computerPage")){
        Column(
            Modifier.weight(1f).align(Alignment.CenterHorizontally).widthIn(max=600.dp).fillMaxWidth()
                .nativeManagementScroll(rememberScrollState()).padding(horizontal=16.dp,vertical=12.dp),
            verticalArrangement=Arrangement.spacedBy(10.dp),
        ){
            if(paired){
                Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(14.dp)){
                    ModernIcon(R.drawable.ic_lucide_monitor,null,Modifier.size(40.dp),Ink)
                    Column(verticalArrangement=Arrangement.spacedBy(4.dp)){
                        Text(host,fontSize=20.sp,fontWeight=FontWeight.SemiBold,color=Ink,maxLines=1,overflow=TextOverflow.Ellipsis)
                        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                            Box(Modifier.size(8.dp).background(when{state.connected->AppColor.StatusOk;state.connecting->Accent;else->AppColor.StatusError},CircleShape))
                            Text(when{
                                state.connected->"已连接 · ${if(state.activeAddress==state.publicUrl&&state.publicUrl.isNotBlank())"公网" else "内网"}"
                                state.connecting->"正在连接"
                                else->"未连接"
                            },fontSize=13.sp,color=Muted)
                        }
                    }
                }
                when{
                    state.connecting->Button(onClick={},enabled=false,modifier=Modifier.fillMaxWidth().height(48.dp).testTag("computerConnecting")){
                        CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp);Spacer(Modifier.width(8.dp));Text("正在连接")
                    }
                    state.connected->if("remote-desktop" in state.capabilities&&onRemoteDesktop!=null){
                        Button(onClick=onRemoteDesktop,modifier=Modifier.fillMaxWidth().height(48.dp).testTag("computerRemoteDesktop")){Text("远程桌面")}
                    }
                    else->Button(onClick={vm.retryConnect()},modifier=Modifier.fillMaxWidth().height(48.dp).testTag("computerReconnect")){Text("重新连接")}
                }
                Text("连接线路",Modifier.padding(top=6.dp),fontSize=15.sp,fontWeight=FontWeight.Medium,color=Ink)
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                    listOf(ConnectionRoute.AUTO to "自动",ConnectionRoute.LOCAL to "内网",ConnectionRoute.PUBLIC to "公网").forEach{(route,label)->
                        val selectedRoute=state.route==route
                        Box(
                            Modifier.weight(1f).height(48.dp).clip(Radius.Control)
                                .background(if(selectedRoute)Accent.copy(alpha=.14f) else Wash)
                                .clickable{selectRoute(route)}
                                .semantics(mergeDescendants=true){selected=selectedRoute;role=Role.RadioButton},
                            contentAlignment=Alignment.Center,
                        ){Text(label,fontSize=14.sp,fontWeight=if(selectedRoute)FontWeight.SemiBold else FontWeight.Normal,color=if(selectedRoute)Accent else Ink)}
                    }
                }
                if(routeHint.isNotBlank())Text(routeHint,fontSize=12.sp,color=Muted)
                if(state.error.isNotBlank()&&routeHint.isBlank())Text(state.error,fontSize=12.sp,color=MaterialTheme.colors.error)
                Divider(color=Ink.copy(alpha=.08f))
                Row(Modifier.fillMaxWidth().clip(Radius.Field).clickable{settingsExpanded=!settingsExpanded}.padding(vertical=12.dp),verticalAlignment=Alignment.CenterVertically){
                    Text("连接设置",Modifier.weight(1f),fontSize=15.sp,fontWeight=FontWeight.Medium,color=Ink)
                    ModernIcon(if(settingsExpanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,null,Modifier.size(18.dp),Muted)
                }
                if(settingsExpanded){
                    NativeConnectionField(address,{address=it;connectionError=""},"内网 HTTPS 地址",modifier=Modifier.testTag("connectionAddress"),keyboardType=androidx.compose.ui.text.input.KeyboardType.Uri)
                    NativeConnectionField(publicUrl,{publicUrl=it;connectionError=""},"公网 HTTPS 地址（可选）",modifier=Modifier.testTag("connectionPublicUrl"),keyboardType=androidx.compose.ui.text.input.KeyboardType.Uri)
                    NativeConnectionField(remotePassword,{remotePassword=it;connectionError=""},"公网独立密码",modifier=Modifier.testTag("connectionPassword"),secret=true)
                    PublicConnectionTest(vm,publicUrl,remotePassword)
                    if(state.credentialStorageWarning.isNotBlank()){
                        Text(state.credentialStorageWarning,fontSize=12.sp,color=MaterialTheme.colors.error,modifier=Modifier.testTag("credentialStorageWarning"))
                        TextButton(onClick={vm.clearStoredCredentials();code="";remotePassword=""}){Text("清除并重新配对")}
                    }
                    NativeConnectionField(certificate,{certificate=it;connectionError=""},"本地证书 SHA-256 指纹",modifier=Modifier.testTag("connectionCertificate"))
                    NativeConnectionField(code,{code=it;connectionError=""},"配对码（重新配对时填写）",modifier=Modifier.testTag("connectionCode"),imeAction=androidx.compose.ui.text.input.ImeAction.Done)
                    OutlinedButton(onClick={openScanner()},modifier=Modifier.fillMaxWidth()){
                        ModernIcon(R.drawable.ic_lucide_qr_code,null,Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("扫描电脑二维码")
                    }
                    if(scanError.isNotBlank())Text(scanError,fontSize=12.sp,color=MaterialTheme.colors.error)
                    if(legacy.isNotEmpty())TextButton(onClick={legacyOpen=true},modifier=Modifier.fillMaxWidth().testTag("legacyMessagesEntry")){
                        Text("查看旧版消息（${legacy.size}）")
                    }
                    if(connectionError.isNotBlank())Text(connectionError,fontSize=12.sp,color=MaterialTheme.colors.error,modifier=Modifier.testTag("connectionFormError"))
                    Button(onClick={saveAndConnect()},enabled=address.isNotBlank(),modifier=Modifier.fillMaxWidth()){
                        Text(if(code.isBlank())"保存并连接" else "连接")
                    }
                }
            }else{
                Button(onClick={openScanner()},modifier=Modifier.fillMaxWidth().height(48.dp)){
                    ModernIcon(R.drawable.ic_lucide_qr_code,null,Modifier.size(20.dp),MaterialTheme.colors.onPrimary)
                    Spacer(Modifier.width(8.dp))
                    Text("扫描电脑二维码")
                }
                if(scanError.isNotBlank())Text(scanError,fontSize=12.sp,color=MaterialTheme.colors.error)
                if(legacy.isNotEmpty())TextButton(onClick={legacyOpen=true},modifier=Modifier.fillMaxWidth().testTag("legacyMessagesEntry")){
                    Text("查看旧版消息（${legacy.size}）")
                }
                Row(Modifier.fillMaxWidth().clip(Radius.Field).clickable{manualExpanded=!manualExpanded}.padding(vertical=10.dp),verticalAlignment=Alignment.CenterVertically){
                    Text("手动填写",Modifier.weight(1f),fontSize=15.sp,fontWeight=FontWeight.Medium,color=Ink)
                    ModernIcon(if(manualExpanded)R.drawable.ic_lucide_chevron_up else R.drawable.ic_lucide_chevron_down,null,Modifier.size(18.dp),Muted)
                }
                if(manualExpanded){
                    NativeConnectionField(address,{address=it;connectionError=""},"内网 HTTPS 地址",modifier=Modifier.testTag("connectionAddress"),keyboardType=androidx.compose.ui.text.input.KeyboardType.Uri)
                    NativeConnectionField(publicUrl,{publicUrl=it;connectionError=""},"公网 HTTPS 地址（可选）",modifier=Modifier.testTag("connectionPublicUrl"),keyboardType=androidx.compose.ui.text.input.KeyboardType.Uri)
                    NativeConnectionField(remotePassword,{remotePassword=it;connectionError=""},"公网独立密码",modifier=Modifier.testTag("connectionPassword"),secret=true)
                    PublicConnectionTest(vm,publicUrl,remotePassword)
                    if(state.credentialStorageWarning.isNotBlank()){
                        Text(state.credentialStorageWarning,fontSize=12.sp,color=MaterialTheme.colors.error,modifier=Modifier.testTag("credentialStorageWarning"))
                        TextButton(onClick={vm.clearStoredCredentials();code="";remotePassword=""}){Text("清除并重新配对")}
                    }
                    NativeConnectionField(certificate,{certificate=it;connectionError=""},"本地证书 SHA-256 指纹",modifier=Modifier.testTag("connectionCertificate"))
                    NativeConnectionField(code,{code=it;connectionError=""},"配对码",modifier=Modifier.testTag("connectionCode"),imeAction=androidx.compose.ui.text.input.ImeAction.Done)
                    Text("扫描后自动填入地址、证书和配对码；公网密码仍需单独填写。",fontSize=12.sp,color=Muted)
                    if(connectionError.isNotBlank())Text(connectionError,fontSize=12.sp,color=MaterialTheme.colors.error,modifier=Modifier.testTag("connectionFormError"))
                    Button(onClick={saveAndConnect()},enabled=address.isNotBlank()&&code.isNotBlank(),modifier=Modifier.fillMaxWidth()){
                        Text("连接")
                    }
                }
            }
        }
    }
}

@Composable private fun NativePairLinkConfirm(vm:NativeViewModel,prompt:NativePairPromptModel,link:NativePairLink){
    val state=vm.state
    NativeAlertDialog(onDismissRequest={prompt.dismiss(vm)},modifier=Modifier.testTag("pairLinkDialog"),
        title={Text("确认连接电脑")},
        text={Column(verticalArrangement=Arrangement.spacedBy(10.dp)){
            Text("收到外部配对链接，连接前请确认电脑地址：",fontSize=14.sp)
            SelectionContainer{Text(link.address,fontFamily=FontFamily.Monospace,fontWeight=FontWeight.Medium)}
            if(link.publicUrl.isNotBlank())SelectionContainer{Text("公网地址：${link.publicUrl}",fontFamily=FontFamily.Monospace,fontSize=13.sp,color=Muted)}
            if(state.connected||state.connecting)Text("确认后将断开当前连接，并替换已保存的电脑地址和凭据。",color=AppColor.StatusWarning,fontSize=13.sp)
        }},
        confirmButton={Button(onClick={prompt.confirm(vm)}){Text("连接该电脑")}},
        dismissButton={TextButton(onClick={prompt.dismiss(vm)}){Text("取消")}})
}

@Composable internal fun NativeLegacyMessagesSheet(records:List<NativeLegacySubmission>,copy:(String)->Unit,close:()->Unit){
    var selected by remember{mutableStateOf<String?>(null)}
    val record=records.find{it.id==selected}
    if(record!=null){
        var copied by remember(record.id){mutableStateOf(false)}
        Sheet("旧消息详情",{selected=null}){
            Text(record.address.ifBlank{"未记录电脑地址"},fontSize=12.sp,color=Muted)
            nativeRunEndLabel(record.submittedAt).takeIf{it.isNotBlank()}?.let{Text(it,fontSize=12.sp,color=Muted)}
            Spacer(Modifier.height(14.dp))
            SelectionContainer{Text(record.text.ifBlank{"（没有文字）"},fontSize=15.sp,lineHeight=23.sp,modifier=Modifier.testTag("legacyMessageText"))}
            if(record.attachmentNames.isNotEmpty()){
                Spacer(Modifier.height(14.dp));Text("附件名称",fontSize=12.sp,color=Muted)
                record.attachmentNames.forEach{name->Text(name,fontSize=14.sp,modifier=Modifier.padding(top=6.dp))}
            }
            Spacer(Modifier.height(14.dp))
            OutlinedButton(onClick={copy(record.text);copied=true},enabled=record.text.isNotBlank(),modifier=Modifier.fillMaxWidth().testTag("copyLegacyMessage")){Text(if(copied)"已复制文字" else "复制文字")}
        }
        return
    }
    Sheet("旧版保存的消息",close){
        Text("原电脑信息不完整。可在这里查看、复制文字，附件保留名称。",fontSize=12.sp,color=Muted)
        records.forEach{item->
            Surface(shape=Radius.Card,color=Wash,modifier=Modifier.fillMaxWidth().padding(top=12.dp).clickable{selected=item.id}.testTag("legacyMessage:${item.id}")){
                Column(Modifier.padding(14.dp)){
                    Text(item.text.ifBlank{"仅包含附件"},fontSize=14.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                    Text(item.address.ifBlank{"未记录电脑地址"},fontSize=12.sp,color=Muted,modifier=Modifier.padding(top=6.dp))
                    if(item.attachmentNames.isNotEmpty())Text("${item.attachmentNames.size} 个附件",fontSize=12.sp,color=Muted)
                }
            }
        }
    }
}

@Composable private fun NativeConnectionRoutes(route:ConnectionRoute,connecting:Boolean,hasPublic:Boolean,select:(ConnectionRoute)->Unit){
    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
        TextButton(onClick={select(ConnectionRoute.LOCAL)},modifier=Modifier.weight(1f)){Text(if(connecting&&route==ConnectionRoute.LOCAL)"重连内网" else "连接内网")}
        TextButton(onClick={select(ConnectionRoute.PUBLIC)},enabled=hasPublic,modifier=Modifier.weight(1f)){Text(if(connecting&&route==ConnectionRoute.PUBLIC)"重连公网" else "连接公网")}
    }
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
        Text(when(route){ConnectionRoute.AUTO->"自动选择：内网优先";ConnectionRoute.LOCAL->"仅使用内网";ConnectionRoute.PUBLIC->"仅使用公网"},Modifier.weight(1f),fontSize=12.sp,color=Muted)
        if(route!=ConnectionRoute.AUTO)TextButton(onClick={select(ConnectionRoute.AUTO)}){Text("恢复自动")}
    }
}

@Composable private fun PublicConnectionTest(vm:NativeViewModel,address:String,password:String,connect:(()->Unit)?=null){
    val s=vm.state
    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
        TextButton(onClick={vm.testPublicConnection(address,password)},enabled=!s.publicTestRunning,modifier=Modifier.weight(1f)){
            Text(if(s.publicTestRunning)"正在测试公网…" else "测试公网连接")
        }
        if(connect!=null)TextButton(onClick=connect,modifier=Modifier.weight(1f)){Text("连接电脑")}
    }
    AnimatedVisibility(s.publicTestMessage.isNotBlank()){
        Column(Modifier.fillMaxWidth().clip(Radius.Section).background(Wash).padding(12.dp)){
            if(s.publicTestRunning)LinearProgressIndicator(Modifier.fillMaxWidth().padding(bottom=8.dp),color=Ink,backgroundColor=Wash)
            Text(s.publicTestMessage,fontSize=13.sp,color=Ink)
            if(s.publicTestPassed)Text(when{
                s.connected->"当前连接：${if(s.activeAddress==s.publicUrl&&s.publicUrl.isNotBlank())"公网" else "内网"}"
                s.connecting->"正在连接${if(s.activeAddress==s.publicUrl&&s.publicUrl.isNotBlank())"公网" else "内网"}…"
                else->"当前未连接"
            },fontSize=12.sp,color=Muted)
        }
    }
}
@Composable internal fun OutgoingBubble(modifier:Modifier=Modifier,content:@Composable ColumnScope.()->Unit){
    val shape=Radius.Composer
    val maxWidth=LocalConfiguration.current.screenWidthDp.dp*0.88f
    Surface(Modifier.widthIn(max=maxWidth).clip(shape).then(modifier).testTag("outgoingBubble"),shape=shape,color=LocalNativeTheme.current.palette.bubble){
        Column(Modifier.padding(16.dp),verticalArrangement=Arrangement.spacedBy(8.dp),content=content)
    }
}

@Composable private fun ApprovalButton(enabled:Boolean,onClick:()->Unit,content:@Composable RowScope.()->Unit){
    Button(enabled=enabled,onClick=onClick,content=content)
}
@Composable internal fun NativeMessageSourceLabel(vm:NativeViewModel,source:NativeMessageSource){
    var avatar by remember(source.avatar,vm.imageRevision){mutableStateOf<android.graphics.Bitmap?>(null)}
    LaunchedEffect(source.avatar,vm.imageRevision){if(source.avatar.startsWith("/api/cloud/avatar/"))try{avatar=vm.loadImage(source.avatar,64).first}catch(e:kotlinx.coroutines.CancellationException){throw e}catch(_:Exception){}}
    Row(Modifier.padding(end=8.dp,bottom=6.dp).testTag("messageSource"),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(5.dp)){
        val image=avatar
        if(image!=null)Image(image.asImageBitmap(),null,Modifier.size(18.dp).testTag("messageSourceAvatar"),contentScale=ContentScale.Fit)
        else NativeHarnessIcon(source.threadId.takeIf{it.isNotBlank()}?.let(::nativeThreadAgent)?:vm.state.harness,Modifier.size(16.dp),Muted)
        Text("来自 ${source.name.ifBlank{if(source.kind=="schedule")"定时任务" else "其他任务"}}",fontSize=12.sp,color=Muted)
    }
}
private val nativeGenericActivitySummary=Regex("^(?:处理过程\\s*[·•]\\s*)?(\\d+)\\s*项操作$")
private val nativeContinuationPrefixes=setOf("me","us","it","them","this","that","now","next","then","also")
internal fun nativeReadableActivityTitle(value:String):Boolean {
    val text=nativeActivityLabel(value)
    if(text.isBlank()||text.none{it.isLetterOrDigit()})return false
    val han=text.count{it in '\u4e00'..'\u9fff'}
    if(han>=8)return true
    val words=text.trimEnd('.','!','?','。','！','？').split(Regex("\\s+")).filter{it.isNotBlank()}
    if(words.isEmpty()||words.first().lowercase() in nativeContinuationPrefixes)return false
    return when {
        words.size>=5->true
        words.size>=3&&text.first().isUpperCase()&&text.lastOrNull() in setOf('.','!','?')->true
        else->false
    }
}
private val nativeGenericOperationTitles=setOf("输出","执行完成","工具调用","运行命令","执行命令","命令执行","工具","tool","call","操作")
/**
 * A gateway-provided title may be used as the collapsed process row.
 * Short Chinese titles ("读取配置") are real names; lone ASCII words ("Read", "edit")
 * are tool identifiers, not something to show instead of the operation count.
 */
internal fun nativeReadableOperationTitle(value:String):Boolean {
    val text=nativeActivityLabel(value)
    if(text.isBlank())return false
    if(text.lowercase() in nativeGenericOperationTitles)return false
    if(isIsolatedAsciiWordFragment(text))return false
    if(text.count{it in '\u4e00'..'\u9fff'}>=2)return true
    return nativeReadableActivityTitle(text)
}
internal fun nativeActivitySummary(events:List<ChatEvent>,running:Boolean=false):String {
    val reasoningTitle=events.firstNotNullOfOrNull{event->
        if(event.type=="reasoning.summary"||event.activityGroupId.isNotBlank())
            nativeActivityLabel(event.activitySummary).takeIf{it.isNotBlank()&&!nativeGenericActivitySummary.matches(it)&&!isIsolatedAsciiWordFragment(it)}
        else null
    }
    if(reasoningTitle!=null)return reasoningTitle.take(80)
    // 压缩组把整段思考折叠成一条事件：正文未回填，组自带的摘要句才是整段思考的结论。
    // 占位首条是思考但组内有操作（activityCount>0）时不是纯思考，不能在这里
    // 误报思考标题，后面按上报操作数走计数，回填前后标题一致。
    val compactThought=events.lastOrNull{it.type=="reasoning.summary"&&it.activityGroupId.isNotBlank()&&it.activityCount<=0}
    if(compactThought!=null){
        val groupSummary=events.filter{it.activityGroupId==compactThought.activityGroupId}
            .firstNotNullOfOrNull{it.activitySummary.takeIf(String::isNotBlank)}
            ?.let(::nativeActivityLabel).orEmpty()
        if(groupSummary.isNotBlank()&&!nativeGenericActivitySummary.matches(groupSummary)&&
            !isIsolatedAsciiWordFragment(groupSummary))return groupSummary.take(80)
        val compactTitle=nativeActivityLabel(compactThought.title)
        if(nativeReadableActivityTitle(compactTitle))return compactTitle.take(80)
        // 组里全是思考且还没产出可读句子：显示思考占位，绝不回退成「1 项操作」。
        if(events.none{it.type!="reasoning.summary"})return "思考摘要"
    }
    val ungroupedEvents=events.filter{it.activityGroupId.isBlank()}
    val ungroupedItems=nativeActivityItems(ungroupedEvents)
    val ungroupedCount=ungroupedItems.count{it.type!="reasoning.summary"}
    val groups=events.filter{it.activityGroupId.isNotBlank()}.distinctBy{it.activityGroupId}
    // 服务器上报 0 的纯思考组保持 0；只有完全没上报时才按 1 估算。
    val groupedCount=groups.sumOf{event->when{
        event.activityCount>=0->event.activityCount
        else->nativeGenericActivitySummary.matchEntire(event.activitySummary)?.groupValues?.get(1)?.toIntOrNull()?:1
    }}
    val count=groupedCount+ungroupedCount
    val latestFocus=ungroupedEvents.lastOrNull{it.toolName=="update_focus"}?.let{ev->
        val raw=ev.detail.ifBlank{ev.command.ifBlank{ev.toolDetails}}
        ev.title.substringAfter(" · ","").takeIf{it.isNotBlank()}?:nativeParseJsonObject(raw)?.optString("focus")?.takeIf{it.isNotBlank()}
    }?.trim().orEmpty()
    val files=events.flatMap{event->event.fileChanges.map{it.path}+if(event.type=="file.changed")event.files else emptyList()}
        .filter{it.isNotBlank()}.distinct().size
    if(latestFocus.isNotBlank()&&count>0){
        val tail=listOfNotNull("$count 项操作",if(files>0)"改动 $files 个文件" else null).joinToString(" · ")
        return "${latestFocus.take(40)} · $tail".take(80)
    }
    val thoughtIndex=events.indexOfLast{it.type=="reasoning.summary"&&it.activityGroupId.isBlank()}
    val thought=events.getOrNull(thoughtIndex)
    var unreadableThought=false
    if(thought!=null){
        var start=thoughtIndex
        while(start>0){
            val previous=events[start-1]
            if(previous.type!="reasoning.summary"||previous.threadId!=thought.threadId||previous.turnId!=thought.turnId||previous.itemId!=thought.itemId||previous.activityGroupId.isNotBlank())break
            if(thought.itemId.isBlank()&&previous.title!=thought.title){
                // 流式标题按前缀增长（"The"→"The user asked"）仍是同一段；
                // 两段独立思考的标题互不为前缀，必须分开。
                val a=previous.title.trim();val b=thought.title.trim()
                if(!(a.startsWith(b)||b.startsWith(a)))break
            }
            start--
        }
        val body=nativeReasoningText(nativeReasoningBody(events.subList(start,thoughtIndex+1)))
        if(body.isNotBlank()){
            val summary=nativeReasoningSummary(body,running&&events.lastOrNull()?.type=="reasoning.summary")
            val label=nativeActivityLabel(summary)
            // A reasoning part can end mid-word when the model switches parts.
            // Never use that fragment as the process title.
            if(label.isNotBlank()&&!isIsolatedAsciiWordFragment(label))return label.take(80)
            unreadableThought=true
        }
        // 空正文（含仅签名）不把「思考摘要」当正文；保留事件自带标题。
        val thoughtTitle=nativeActivityLabel(thought.title)
        if(nativeReadableActivityTitle(thoughtTitle))return thoughtTitle.take(80)
    }
    val provided=events.firstOrNull{it.activitySummary.isNotBlank()}?.activitySummary?.let(::nativeActivityLabel)
    if(provided!=null&&!nativeGenericActivitySummary.matches(provided))return provided.take(80)
    // 只有一个操作时直接显示它的名字（「读取配置」），比「1 项操作」有信息量；
    // 多个操作仍用计数，避免标题随最后一步乱跳。
    if(count==1&&groups.isEmpty()){
        val names=events.filter{it.activityGroupId.isBlank()}.map{it.title}.filter(::nativeReadableOperationTitle).distinct()
        if(names.size==1)return names.single().take(80)
    }
    // File metadata is already parsed; do not inspect patch bodies or load deferred content here.
    return listOfNotNull(if(count>0)"$count 项操作" else null,if(files>0)"改动 $files 个文件" else null)
        .joinToString(" · ").ifBlank{when{
            unreadableThought->"思考摘要"
            else->"操作"
        }}
}

/** 持续继续属于单个会话：开关和时长都写在该会话的 meta 上。 */
@Composable private fun NativeAutoContinueSection(vm:NativeViewModel,s:NativeState){
    val muted=MaterialTheme.colors.onSurface.copy(alpha=.65f)
    LaunchedEffect(s.threadId){vm.loadAutoContinue()}
    DashboardCard(modifier=Modifier.testTag("autoContinueSection")){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
            Column(Modifier.weight(1f).padding(end=12.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                Text("持续继续",fontSize=14.sp,fontWeight=FontWeight.Medium)
                Text(if(s.autoContinueEnabled)"回合结束自动发送“继续”，到 "+
                    java.text.SimpleDateFormat("HH:mm",java.util.Locale.getDefault()).format(java.util.Date(s.autoContinueUntil))
                    else "开启后本会话回合结束自动发送“继续”，保持任务一直运行",fontSize=11.sp,color=muted)
            }
            DashboardSwitch(s.autoContinueEnabled,{vm.setAutoContinue(!s.autoContinueEnabled,60)},enabled=s.connected&&!s.autoContinueBusy,modifier=Modifier.testTag("autoContinue"))
        }
        if(!s.autoContinueEnabled)Row(Modifier.padding(top=4.dp),horizontalArrangement=Arrangement.spacedBy(2.dp)){
            listOf(30 to "30 分钟",60 to "1 小时",120 to "2 小时",240 to "4 小时").forEach{(minutes,label)->
                TextButton(onClick={vm.setAutoContinue(true,minutes)},enabled=s.connected&&!s.autoContinueBusy,modifier=Modifier.testTag("autoContinue$minutes")){Text(label,fontSize=12.sp)}
            }
        }
        if(s.autoContinueError.isNotBlank())Text(s.autoContinueError,color=MaterialTheme.colors.error,fontSize=12.sp)
        if(s.autoContinueEnabled)Text("手动停止的那一轮不会自动继续；下一轮正常结束后继续自动运行。",fontSize=11.sp,color=muted)
    }
}
