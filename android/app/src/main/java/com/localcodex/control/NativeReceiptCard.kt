package com.localcodex.control

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// Leave actionable receipts and batches visible. A message or a tool between
// two runs always ends the group, even when both refer to the same peer.
internal fun receiptRunEnd(blocks:List<NativeBlock>,start:Int):Int{
    fun kind(block:NativeBlock):String?{
        if(block.children.isNotEmpty()||block.activities.isNotEmpty()||block.checklist.isNotEmpty())return null
        val e=block.event
        if(e.type=="huddle.message")return "huddle"
        if(e.itemId.startsWith("subagent-batch:")||e.title=="子代理等待审批"||e.title=="子代理写租约冲突")return null
        return if((e.type=="subagent.resumed"||isNativeSubagentReceipt(e))&&
            e.status in setOf("ok","completed","success"))"agent" else null
    }
    val first=blocks[start].event
    val type=kind(blocks[start])?:return start+1
    var end=start+1
    while(end<blocks.size){
        val next=blocks[end]
        if(next.event.threadId!=first.threadId||next.event.turnId!=first.turnId||kind(next)!=type)break
        end++
    }
    return end
}

@Composable private fun ReceiptSurface(tag:String,content:@Composable ColumnScope.()->Unit){
    NativeLiquidSurface(Modifier.fillMaxWidth().testTag(tag),
        shape=Radius.Card,kind=NativeGlassKind.INSET,color=lerp(MaterialTheme.colors.surface,NativeWash,.74f)){
        Column(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=6.dp),content=content)
    }
}

private fun receiptPreview(text:String)=text.take(320).lineSequence().map{it.trim()}.filter{it.isNotEmpty()}.joinToString(" ")

@Composable private fun RoundTokenUsage(event:ChatEvent,expanded:Boolean){
    val rows=event.subagentReceipt?.tokens.orEmpty()
    if(rows.isEmpty())return
    val batch=event.itemId.startsWith("subagent-batch:")
    if(batch&&!expanded&&rows.size>1)return
    for(row in rows){
        val label=remember(row,expanded,batch){
            val rate=String.format(java.util.Locale.ROOT,"%.1f%%",100.0*row.cached/row.input)
            val name=if(batch&&row.name.isNotBlank())"${row.name} · " else ""
            val counts=if(expanded)" · ${row.cached} / ${row.input} 输入 Token" else ""
            "${name}本轮缓存命中率 $rate$counts"
        }
        Text(label,Modifier.padding(start=if(expanded)0.dp else 22.dp,bottom=4.dp),fontSize=12.sp,lineHeight=17.sp,color=NativeMuted)
    }
}

@Composable private fun ReceiptPreview(preview:String,lines:Int,toggle:()->Unit){
    Text(preview,Modifier.fillMaxWidth().nativeChatTextClick(onClick=toggle).padding(start=22.dp,bottom=4.dp),
        color=NativeMuted,fontSize=13.sp,lineHeight=19.sp,maxLines=lines,overflow=TextOverflow.Ellipsis)
}

@Composable private fun ReceiptHeading(
    huddle:Boolean,title:String,target:String,vm:NativeViewModel?,count:Int,status:String,tint:Color,
    expanded:Boolean,details:Boolean,event:ChatEvent,toggle:()->Unit
){
    val group=count>1
    val link=vm!=null&&target.isNotBlank()&&!target.startsWith("block-")
    val action=Modifier.heightIn(min=34.dp).nativeChatTextClick(enabled=details,onClick=toggle)
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
        Row(action.padding(end=6.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
            ModernIcon(if(huddle)R.drawable.ic_lucide_messages_square else R.drawable.ic_lucide_bot,null,
                Modifier.size(16.dp),if(huddle)NativeAccent else NativeMuted)
            if(!huddle&&group)Text("子代理",fontSize=14.sp,fontWeight=FontWeight.SemiBold,color=NativeInk)
            if(group)Text(count.toString(),Modifier.background(NativeInk.copy(alpha=.07f),Radius.Chip).padding(horizontal=6.dp,vertical=1.dp),
                fontSize=11.sp,fontWeight=FontWeight.Medium,color=NativeInk)
        }
        if(huddle&&title.isNotBlank())Text(status,action.wrapContentHeight().padding(end=5.dp),fontSize=12.sp,color=NativeMuted)
        if(title.isNotBlank()){
            Row(Modifier.weight(1f),verticalAlignment=Alignment.CenterVertically){
                Row(Modifier.weight(1f,fill=false).heightIn(min=34.dp).nativeChatTextClick(enabled=link||details){
                    if(link)vm?.openThreadById(target) else toggle()
                },verticalAlignment=Alignment.CenterVertically){
                    Text(title,Modifier.weight(1f,fill=false),fontSize=14.sp,fontWeight=FontWeight.Medium,
                        color=NativeInk,maxLines=if(expanded)2 else 1,overflow=TextOverflow.Ellipsis)
                    if(link)ModernIcon(R.drawable.ic_lucide_external_link,"打开会话",Modifier.padding(start=4.dp).size(12.dp),NativeMuted)
                }
            }
        }
        Row(action.then(if(title.isBlank())Modifier.weight(1f) else Modifier).padding(start=12.dp),
            verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp,Alignment.End)){
            if(huddle&&(!group||!expanded))HuddleKindTag(event.status)
            if(!huddle&&!group){
                Box(Modifier.size(6.dp).background(tint,Radius.Chip))
                Text(status,color=NativeMuted,fontSize=12.sp,maxLines=1)
            }
            if(details){
                val angle=animateFloatAsState(if(expanded)180f else 0f,nativeChevronMotion(),label="receiptChevron")
                ModernIcon(R.drawable.ic_lucide_chevron_down,if(expanded)"收起详情" else "展开详情",
                    Modifier.size(16.dp).graphicsLayer{rotationZ=angle.value},NativeMuted)
            }
        }
    }
}

@Composable internal fun NativeReceiptGroup(block:NativeBlock,count:Int,vm:NativeViewModel,onRead:()->Unit){
    val event=block.event
    val huddle=event.type=="huddle.message"
    var expanded by vm.timelineDisclosure(event.threadId,"receiptGroup",block.key)
    val peer=if(huddle)event.title else event.messageSource?.name.orEmpty()
    val toggle={onRead();expanded=!expanded}
    ReceiptSurface(block.key){
        ReceiptHeading(huddle,if(expanded)"" else peer,event.messageSource?.threadId.orEmpty(),vm,count,
            if(event.stream=="outgoing")"发给" else "来自",NativeMuted,expanded,true,event,toggle)
        if(!expanded){
            val preview=remember(event){receiptPreview(if(huddle)event.text else nativeReceiptContent(event).summary)}
            if(preview.isNotBlank())ReceiptPreview(preview,1,toggle)
            event.huddleMessage?.let{HuddleReceiptLine(it,Modifier.padding(start=22.dp,bottom=3.dp))}
        }
    }
}

@Composable
internal fun NativeReceiptCard(event:ChatEvent,vm:NativeViewModel?,onRead:()->Unit={}){
    val huddle=event.type=="huddle.message"
    val huddleTarget=if(huddle)event.messageSource?.threadId.orEmpty() else ""
    val batch=event.itemId.startsWith("subagent-batch:")
    val targets=remember(event){if(huddle)emptyList() else nativeSubagentReceiptTargets(event)}
    val content=remember(event){if(huddle)NativeReceiptContent(event.text,"") else nativeReceiptContent(event)}
    val batchContent=remember(batch,content){if(batch)nativeBatchContent(content.summary) else null}
    val members=batchContent?.members.orEmpty()
    val id=event.eventId.ifBlank{"${event.itemId}|${event.turnId}|${event.createdAt}"}
    val disclosure:MutableState<Boolean> = vm?.timelineDisclosure(event.threadId,"receipt",id) ?: remember(id){mutableStateOf(false)}
    val expanded=disclosure.value
    val clipboard=LocalClipboardManager.current
    val (status,tint)=when{
        huddle->nativeHuddleKindLabel(event.status).ifBlank{"消息"} to NativeAccent
        event.title=="子代理等待审批"->"等待审批" to AppColor.StatusWarning
        event.title=="子代理写租约冲突"->"写入冲突" to AppColor.StatusWarning
        event.status in setOf("error","failed")->"执行失败" to AppColor.StatusError
        event.status in setOf("stopped","cancelled","interrupted")->"已停止" to NativeMuted
        batch&&event.title !in setOf("批次已完成","子代理批次已完成")->when(event.status){
            "running","starting"->"进行中" to NativeAccent
            "queued"->"排队中" to NativeMuted
            "ok","success","completed"->"已返回" to NativeAccent
            else->"状态未知" to NativeMuted
        }
        event.status in setOf("ok","completed","success")->"已完成" to AppColor.StatusOk
        else->"已返回" to NativeAccent
    }
    val names=remember(vm,targets){
        derivedStateOf {
            targets.mapIndexed{index,target->
                target.name.ifBlank{
                    val state=vm?.state
                    val thread=state?.threads?.find{it.id==target.threadId}
                        ?:state?.projectThreads?.values?.firstNotNullOfOrNull{project->project.rows.find{it.id==target.threadId}}
                    thread?.let(::nativeSubagentPrimaryTitle)?:if(targets.size>1)"子代理 ${index+1}" else "子代理"
                }
            }
        }
    }.value
    val title=when{
        huddle->event.title
        batch->event.messageSource?.name?.takeIf{it.isNotBlank()}?:"子代理批次"
        targets.size>1->"子代理结果 · ${targets.size} 项"
        else->names.firstOrNull()?:"子代理"
    }
    val text=batchContent?.prose?:content.summary
    val details=content.summary.isNotBlank()||content.metadata.isNotBlank()||event.detailsDeferred||targets.size>1||!event.subagentReceipt?.tokens.isNullOrEmpty()
    val loadDetails=event.detailsDeferred&&expanded
    val connected by remember(vm){derivedStateOf{vm?.state?.connected==true}}
    val currentThread by remember(vm,event.threadId){derivedStateOf{vm?.state?.threadId==event.threadId}}
    val canLoad=loadDetails&&event.eventId.isNotBlank()&&event.threadId.isNotBlank()&&connected&&currentThread
    if(loadDetails&&canLoad&&vm!=null){
        LaunchedEffect(vm,event.threadId,id,vm.activityLoadEpoch){
            vm.loadActivityDetails(event.threadId,listOf(event.eventId),retry=false)
        }
    }
    val target=if(huddle)huddleTarget else targets.singleOrNull()?.threadId.orEmpty().takeUnless{it.startsWith("block-")}.orEmpty()
    ReceiptSurface(if(huddle)id else "subagentResumed"){
        val direction=if(event.stream=="outgoing")"发给" else "来自"
        ReceiptHeading(huddle,title,target,vm,1,if(huddle)direction else status,tint,expanded,details,event){onRead();disclosure.value=!expanded}
        if(!expanded&&details){
            val preview=remember(text,huddle,members){
                if(members.isNotEmpty()){
                    val failed=members.count{it.state=="failed"}
                    val stopped=members.count{it.state=="interrupted"||it.state=="cancelled"}
                    listOfNotNull("${members.size} 名成员","$failed 项失败".takeIf{failed>0},"$stopped 项中止".takeIf{stopped>0},
                        members.take(3).joinToString("、"){it.name}).joinToString(" · ")
                }
                else receiptPreview(if(huddle)text else text.trimStart('#',' ','\n').replace("**",""))
            }
            if(preview.isNotBlank())ReceiptPreview(preview,if(huddle)1 else 2){onRead();disclosure.value=true}
        }
        if(!expanded)event.huddleMessage?.let{HuddleReceiptLine(it,Modifier.padding(start=22.dp,bottom=3.dp))}
        if(!huddle)RoundTokenUsage(event,expanded)
        if(expanded)Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(8.dp)){
            if(members.isNotEmpty()){
                Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(6.dp)){
                    members.forEach{member->
                        val (label,color)=when(member.state){
                            "completed"->"已完成" to AppColor.StatusOk
                            "failed"->"执行失败" to AppColor.StatusError
                            "interrupted"->"已中断" to NativeMuted
                            "cancelled"->"已取消" to NativeMuted
                            "running"->"进行中" to NativeAccent
                            "starting"->"启动中" to NativeAccent
                            "queued"->"排队中" to NativeMuted
                            "pending"->"等待中" to NativeMuted
                            else->"状态未知" to NativeMuted
                        }
                        Column{
                            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
                                Text(member.name,Modifier.weight(1f),fontSize=14.sp,fontWeight=FontWeight.Medium,maxLines=2,overflow=TextOverflow.Ellipsis)
                                Text(label,color=color,fontSize=12.sp)
                            }
                            if(member.summary.isNotBlank())Text(member.summary,color=NativeMuted,fontSize=13.sp,lineHeight=19.sp,
                                maxLines=Int.MAX_VALUE)
                        }
                    }
                }
            }
            if(text.isNotBlank()){
                if(huddle)SelectionContainer{Text(text,fontSize=14.sp,lineHeight=22.sp)}
                else NativeMarkdown(text)
            }
            event.huddleMessage?.let{HuddleReceiptLine(it)}
            if(loadDetails){
                val error by remember(vm,id){derivedStateOf{vm?.state?.activityErrors?.get(event.eventId)}}
                val loading by remember(vm,id){derivedStateOf{vm?.state?.activityLoading?.contains(event.eventId)==true}}
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
                    val message=when{
                        !connected->"尚未连接电脑"
                        event.eventId.isBlank()||event.threadId.isBlank()->"回执缺少会话或事件编号"
                        !currentThread->"请在原会话中查看回执"
                        loading||error==null->"正在加载回执…"
                        else->error.orEmpty().ifBlank{"此记录的详情暂不可用"}
                    }
                    Text(message,Modifier.weight(1f),color=NativeMuted,fontSize=12.sp,lineHeight=18.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                    if(canLoad&&vm!=null&&!loading&&error!=null)
                        Text("重试",Modifier.nativeChatTextClick{vm.loadActivityDetails(event.threadId,listOf(event.eventId),retry=true)}
                            .padding(horizontal=6.dp,vertical=8.dp),color=NativeAccent,fontSize=13.sp)
                }
            }else if(batch&&content.summary.isBlank()){
                Text("回执未包含成员详情",color=NativeMuted,fontSize=12.sp)
            }
            if(content.metadata.isNotBlank()){
                SelectionContainer{Text(content.metadata,color=NativeMuted,fontSize=12.sp,lineHeight=18.sp)}
            }
            if(vm!=null&&targets.size>1)targets.forEachIndexed{index,target->
                if(target.threadId.isNotBlank()&&!target.threadId.startsWith("block-")){
                    Row(Modifier.fillMaxWidth().testTag("subagentResumedTarget:${target.threadId}").nativeChatTextClick{vm.openThreadById(target.threadId)}
                        .heightIn(min=40.dp),verticalAlignment=Alignment.CenterVertically){
                        Text(names[index],Modifier.weight(1f),fontSize=14.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
                        ModernIcon(R.drawable.ic_lucide_chevron_right,"打开子代理会话",Modifier.size(16.dp),NativeMuted)
                    }
                }
            }

            val resumed=event.type=="subagent.resumed"||(batch&&event.messageSource?.resumed==true)
            val info=if(resumed)"已接续" else ""
            if(info.isNotBlank()||target.isNotBlank()||content.summary.isNotBlank()){
                Divider(color=NativeInk.copy(alpha=.07f))
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                    Text(info,Modifier.weight(1f),color=NativeMuted,fontSize=12.sp,lineHeight=18.sp)
                    if(!huddle)NativeEndTimeMenu(event.createdAt)
                    if(content.summary.isNotBlank())IconButton(onClick={clipboard.setText(AnnotatedString(content.summary))},modifier=Modifier.size(40.dp)){
                        ModernIcon(R.drawable.ic_lucide_copy,if(huddle)"复制消息" else "复制结果",Modifier.size(17.dp),NativeMuted)
                    }
                    if(vm!=null&&target.isNotBlank()){
                        Text("打开会话",Modifier.testTag(if(huddle)"huddleOpen:$target" else "subagentResumedOpen:$target").nativeChatTextClick{vm.openThreadById(target)}
                            .padding(horizontal=4.dp,vertical=10.dp),color=NativeAccent,fontSize=13.sp)
                    }
                }
            }
        }
    }
}
