package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.CircularProgressIndicator
import androidx.compose.material.MaterialTheme
import androidx.compose.material.Text
import androidx.compose.material.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

internal fun nativeHuddleKindLabel(kind:String):String=when(kind){
    "ask"->"询问";"tell"->"告知";"reply"->"回复";else->kind
}

@Composable internal fun HuddleKindTag(kind:String){
    val label=nativeHuddleKindLabel(kind).ifBlank{"消息"}
    val tint=when(kind){
        "ask"->NativeAccent
        "reply"->AppColor.StatusOk
        else->NativeMuted
    }
    Text(label,Modifier.background(tint.copy(alpha=.11f),Radius.Chip).padding(horizontal=7.dp,vertical=2.dp),
        color=tint,fontSize=11.sp,lineHeight=15.sp,fontWeight=FontWeight.Medium,maxLines=1)
}

@Composable internal fun HuddleReceiptLine(message:NativeHuddleConversationMessage,modifier:Modifier=Modifier){
    val line=remember(message){message.receiptLine()}
    if(line.isNotBlank())Text(line,modifier,color=NativeMuted,fontSize=11.sp,lineHeight=16.sp)
}

internal fun NativeViewModel.huddleContact(peer:NativeHuddleConversationPeer):NativeMessageSource{
    val member=huddleMemberFor(peer.peerId)
    val id=peer.threadId.ifBlank{member?.sessionId.orEmpty()}
    val lookup=id.ifBlank{peer.peerId}
    val thread=state.threads.find{it.id==lookup}
        ?:state.projectThreads.values.firstNotNullOfOrNull{project->project.rows.find{it.id==lookup}}
    val title=peer.threadTitle.ifBlank{thread?.title.orEmpty()}
        .ifBlank{member?.name.orEmpty()}.ifBlank{peer.name.takeIf{id.isBlank()}.orEmpty()}
    return NativeMessageSource("huddle",nativeDisplayThreadTitle(title),thread?.id?:id)
}

internal fun NativeHuddleConversationMessage.waitingForRead()=direction=="outgoing"&&readAt.isBlank()&&
    repliedAt.isBlank()&&processedAt.isBlank()&&deliveryState.ifBlank{state} in setOf("queued","sending","inboxed","injected","delivered")

internal fun NativeHuddleConversationMessage.receiptLine():String{
    val sent=nativeMessageTime(createdAt)
    val read=nativeMessageTime(readAt)
    val status=when(val value=deliveryState.ifBlank{state}){
        "queued"->"排队中"
        "sending"->"发送中"
        "inboxed"->"已入箱"
        "injected"->"已送入会话"
        "delivered"->"已送达"
        "read"->"已读"
        "processed"->"已处理"
        "replied"->"已回复"
        "replaced"->"已替换"
        "failed"->"发送失败"
        "expired"->"已过期"
        else->value
    }
    return listOfNotNull(
        "发送 $sent".takeIf{sent.isNotBlank()},
        "已读 $read".takeIf{read.isNotBlank()},
        status.takeIf{it.isNotBlank()&&(read.isBlank()||it in setOf("已处理","已回复","发送失败"))}
    ).joinToString(" · ")
}

/** Shows what the open session is doing in Huddle, with an expandable list of other sessions in the same workspace. */
@Composable internal fun NativeHuddleWorkspaceStatusCard(
    vm:NativeViewModel,
    threadId:String,
    workspacePath:String,
    onOpenThread:(String)->Unit,
    modifier:Modifier=Modifier,
){
    val self=vm.huddleMemberFor(threadId)
    val resolvedWorkspace=workspacePath.ifBlank{self?.workspace.orEmpty()}
    val peers=remember(vm.huddleMembers,resolvedWorkspace,threadId){
        vm.huddleMembersInWorkspace(resolvedWorkspace,excludeThreadId=threadId)
    }
    var expanded by remember(threadId,resolvedWorkspace){mutableStateOf(false)}
    if(self==null && peers.isEmpty())return
    Column(
        modifier.fillMaxWidth().clip(Radius.Field).background(NativeInk.copy(alpha=.055f)).padding(horizontal=12.dp,vertical=10.dp).testTag("huddleWorkspaceStatusCard"),
        verticalArrangement=Arrangement.spacedBy(6.dp),
    ){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
            Text("当前分工与进度",Modifier.weight(1f),fontSize=12.sp,fontWeight=FontWeight.SemiBold,color=NativeInk)
            val statusText=self?.status?.takeIf{it.isNotBlank()}?.let(::nativeHuddleStatusLabel)?:"未加入活跃协作"
            val statusTint=when(self?.status){
                "running"->AppColor.StatusOk
                "waiting_approval","waiting_lease"->NativeAccent
                "error"->MaterialTheme.colors.error
                else->NativeMuted
            }
            Text(statusText,Modifier.background(statusTint.copy(alpha=.12f),Radius.Chip).padding(horizontal=7.dp,vertical=2.dp),color=statusTint,fontSize=11.sp,fontWeight=FontWeight.Medium,maxLines=1)
        }
        if(self!=null){
            val metaParts=listOfNotNull(
                self.role.takeIf{it.isNotBlank()},
                self.harness.takeIf{it.isNotBlank()},
                self.groupId.takeIf{it.isNotBlank()}?.let{"组：$it"},
            )
            if(metaParts.isNotEmpty())Text(metaParts.joinToString(" · "),fontSize=11.sp,color=NativeMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
            val dispatchedTask=self.currentTask.ifBlank{self.name}.trim()
            val responsibility=self.charter.ifBlank{dispatchedTask}
            Text(
                if(responsibility.isNotBlank())"负责：$responsibility" else "负责：未登记职责",
                fontSize=12.sp,
                color=if(responsibility.isNotBlank())NativeInk else NativeMuted,
                maxLines=3,
                overflow=TextOverflow.Ellipsis,
            )
            // Substantive progress only: manual/plan/commentary doing first, then the
            // dispatched task when it is not already the responsibility fallback.
            // Tool activity stays in the step list below, never as the progress line.
            val progressText=self.currentWork ?: dispatchedTask.takeIf{self.charter.isNotBlank() && it.isNotBlank()}
            val progressSource=when{
                self.currentWork==null->""
                self.doingSource=="plan"->"（计划）"
                self.doingSource=="reported"->"（汇报）"
                self.doingSource=="commentary"->"（实时）"
                else->""
            }
            Text(
                if(!progressText.isNullOrBlank())"进度$progressSource：$progressText" else "进度：暂无具体进展",
                fontSize=12.sp,
                color=if(!progressText.isNullOrBlank())NativeInk else NativeMuted,
                maxLines=3,
                overflow=TextOverflow.Ellipsis,
            )
            if(self.files.isNotEmpty())Text("涉及文件："+self.files.take(3).joinToString("、")+if(self.files.size>3)" 等${self.files.size}个" else "",fontSize=11.sp,color=NativeMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
            val recent=self.recentActivities.filter{it.label.isNotBlank()&&it.label!="处理中"&&it.label!="进行中"&&it.label!="运行中"}.take(3)
            if(recent.isNotEmpty()){
                Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
                    Text("最近步骤：",fontSize=11.sp,fontWeight=FontWeight.Medium,color=NativeMuted)
                    recent.forEach{step->
                        val mark=when(step.status){"running"->"…";"error","failed"->"×";"cancelled"->"–";else->"✓"}
                        Text("$mark ${step.label}",fontSize=11.sp,color=NativeMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                }
            }
            self.externalMail.forEach{line->Text(line,fontSize=11.sp,color=NativeMuted,maxLines=2,overflow=TextOverflow.Ellipsis)}
        }else{
            Text("当前会话暂无分工信息，可展开查看同工作区其他会话。",fontSize=12.sp,color=NativeMuted)
        }
        if(peers.isNotEmpty()){
            Row(
                Modifier.fillMaxWidth().clip(Radius.Field).nativeChatTextClick{expanded=!expanded}.padding(vertical=4.dp).testTag("huddleWorkspaceOthersToggle"),
                verticalAlignment=Alignment.CenterVertically,
                horizontalArrangement=Arrangement.spacedBy(6.dp),
            ){
                val activeCount=peers.count{it.isActive}
                val label=if(activeCount>0)"本工作区其他会话（${peers.size} · ${activeCount} 活跃）" else "本工作区其他会话（${peers.size}）"
                Text(label,Modifier.weight(1f),fontSize=12.sp,fontWeight=FontWeight.Medium,color=NativeAccent,maxLines=1,overflow=TextOverflow.Ellipsis)
                Text(if(expanded)"收起 ▴" else "展开 ▾",fontSize=11.sp,color=NativeMuted)
            }
            if(expanded){
                Column(Modifier.fillMaxWidth().testTag("huddleWorkspaceOthersList"),verticalArrangement=Arrangement.spacedBy(6.dp)){
                    peers.forEach{item->
                        val targetId=item.sessionId.trim()
                        val canOpen=targetId.isNotBlank()&&!targetId.startsWith("workflow:")&&!targetId.startsWith("host:")
                        val displayName=nativeDisplayThreadTitle(item.name.ifBlank{item.currentTask}.ifBlank{targetId.ifBlank{item.agentId}},"会话")
                        Column(
                            Modifier.fillMaxWidth().clip(Radius.Field).background(NativeInk.copy(alpha=.045f)).nativeChatTextClick(enabled=canOpen){onOpenThread(targetId)}.padding(horizontal=10.dp,vertical=7.dp).testTag("huddleWorkspacePeer:${targetId.ifBlank{item.agentId}}"),
                            verticalArrangement=Arrangement.spacedBy(2.dp),
                        ){
                            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                                Text(displayName,Modifier.weight(1f),fontSize=13.sp,fontWeight=FontWeight.Medium,color=if(canOpen)NativeAccent else NativeInk,maxLines=1,overflow=TextOverflow.Ellipsis)
                                val st=item.status.takeIf{it.isNotBlank()}?.let(::nativeHuddleStatusLabel).orEmpty()
                                if(st.isNotBlank())Text(st,fontSize=11.sp,color=NativeMuted,maxLines=1)
                            }
                            if(item.charter.isNotBlank()){
                                Text("负责：${item.charter}",fontSize=11.sp,color=NativeMuted,maxLines=2,overflow=TextOverflow.Ellipsis)
                            }
                            item.currentWork?.takeUnless{it==displayName}?.let{
                                Text("进度：$it",fontSize=12.sp,color=NativeInk,maxLines=2,overflow=TextOverflow.Ellipsis)
                            }
                            val peerMeta=listOfNotNull(
                                item.harness.takeIf{it.isNotBlank()},
                                item.role.takeIf{it.isNotBlank()},
                                item.files.takeIf{it.isNotEmpty()}?.let{files->files.take(2).joinToString("、")+if(files.size>2)" 等${files.size}个" else ""},
                            )
                            if(peerMeta.isNotEmpty())Text(peerMeta.joinToString(" · "),fontSize=11.sp,color=NativeMuted,maxLines=1,overflow=TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

/** Read-only Huddle history of the current session: peers first, then the two-way thread with one peer. */
@Composable internal fun NativeHuddleConversationsSheet(vm:NativeViewModel,threadId:String,onClose:()->Unit){
    val connected=vm.state.connected
    val address=vm.state.address
    val activeAddress=vm.state.activeAddress
    val scopeKey=listOf(threadId,connected.toString(),address,activeAddress)
    var peers by remember(scopeKey){mutableStateOf<List<NativeHuddleConversationPeer>?>(null)}
    var peersNextCursor by remember(scopeKey){mutableStateOf<String?>(null)}
    var peersError by remember(scopeKey){mutableStateOf("")}
    var peersLoadingMore by remember(scopeKey){mutableStateOf(false)}
    var selected by remember(scopeKey){mutableStateOf<NativeHuddleConversationPeer?>(null)}
    var refreshTick by remember(scopeKey){mutableIntStateOf(0)}
    var messages by remember(scopeKey,selected?.peerId,refreshTick){mutableStateOf<List<NativeHuddleConversationMessage>?>(null)}
    var messagesNextCursor by remember(scopeKey,selected?.peerId,refreshTick){mutableStateOf<String?>(null)}
    var messagesError by remember(scopeKey,selected?.peerId,refreshTick){mutableStateOf("")}
    var messagesLoadingMore by remember(scopeKey,selected?.peerId,refreshTick){mutableStateOf(false)}

    val scope=rememberCoroutineScope()

    fun isCurrent(api:GatewayClient,peerId:String?,conn:Boolean,addr:String):Boolean=
        api===vm.client&&vm.state.threadId==threadId&&vm.state.connected==conn&&vm.state.address==addr&&(peerId==null||selected?.peerId==peerId)

    LaunchedEffect(threadId,vm.uiForeground,connected,refreshTick){
        if(vm.uiForeground && connected){
            vm.loadHuddleState(force=refreshTick>0)
            vm.watchHuddleWork()
        }
    }
    LaunchedEffect(threadId,connected,address,activeAddress,refreshTick){
        if(selected!=null)return@LaunchedEffect
        peers=null;peersNextCursor=null;peersError=""
        if(vm.state.threadId!=threadId){peers=emptyList();peersError="会话已切换，请重新打开 Huddle 往来";return@LaunchedEffect}
        val api=vm.client
        if(api==null||!connected){peers=emptyList();peersError=if(connected)"" else "连接电脑后查看 Huddle 联系";return@LaunchedEffect}
        try{
            val page=api.huddleConversationPeers(threadId)
            if(!isCurrent(api,null,connected,address))return@LaunchedEffect
            peers=page.peers;peersNextCursor=page.nextCursor
        }catch(e:CancellationException){throw e}
        catch(e:Exception){if(isCurrent(api,null,connected,address)){peers=emptyList();peersError=e.message.orEmpty().ifBlank{"读取失败，请重试"}}}
    }

    LaunchedEffect(threadId,selected?.peerId,connected,address,activeAddress,refreshTick){
        val peer=selected?:return@LaunchedEffect
        messages=null;messagesNextCursor=null;messagesError=""
        if(vm.state.threadId!=threadId){messages=emptyList();messagesError="会话已切换，请重新打开 Huddle 往来";return@LaunchedEffect}
        val api=vm.client
        if(api==null||!connected){messages=emptyList();messagesError=if(connected)"" else "连接电脑后查看 Huddle 消息";return@LaunchedEffect}
        try{
            val page=api.huddleConversationMessages(threadId,peer.peerId)
            if(!isCurrent(api,peer.peerId,connected,address))return@LaunchedEffect
            messages=page.messages;messagesNextCursor=page.nextCursor
        }catch(e:CancellationException){throw e}
        catch(e:Exception){if(isCurrent(api,peer.peerId,connected,address)){messages=emptyList();messagesError=e.message.orEmpty().ifBlank{"读取失败，请重试"}}}
    }

    LaunchedEffect(selected?.peerId,vm.uiForeground,connected,refreshTick,messages?.any{it.waitingForRead()}){
        val peer=selected?:return@LaunchedEffect
        val api=vm.client?:return@LaunchedEffect
        if(!vm.uiForeground||!connected)return@LaunchedEffect
        while(messages?.any{it.waitingForRead()}==true){
            kotlinx.coroutines.delay(10_000)
            try{
                val latest=api.huddleConversationMessages(threadId,peer.peerId,limit=100).messages
                if(!isCurrent(api,peer.peerId,connected,address))return@LaunchedEffect
                messages=(latest+messages.orEmpty()).distinctBy{it.id}.sortedBy{it.createdAt}
            }catch(e:CancellationException){throw e}
            catch(_:Exception){continue}
        }
    }

    fun loadOlderPeers(){
        val cursor=peersNextCursor?:return
        val api=vm.client?:return
        if(peersLoadingMore||!connected)return
        peersLoadingMore=true
        scope.launch{
            try{
                val page=api.huddleConversationPeers(threadId,cursor=cursor)
                if(isCurrent(api,null,connected,address)&&peersNextCursor==cursor){
                    peers=((peers?:emptyList())+page.peers).distinctBy{it.peerId};peersNextCursor=page.nextCursor;peersError=""
                }
            }catch(e:CancellationException){throw e}
            catch(e:Exception){if(isCurrent(api,null,connected,address))peersError=e.message.orEmpty().ifBlank{"读取失败，请重试"}}
            finally{if(api===vm.client)peersLoadingMore=false}
        }
    }

    fun loadOlderMessages(){
        val peer=selected?:return
        val cursor=messagesNextCursor?:return
        val api=vm.client?:return
        if(messagesLoadingMore||!connected)return
        messagesLoadingMore=true
        scope.launch{
            try{
                val page=api.huddleConversationMessages(threadId,peer.peerId,cursor=cursor)
                if(isCurrent(api,peer.peerId,connected,address)&&messagesNextCursor==cursor){
                    messages=(page.messages+(messages?:emptyList())).distinctBy{it.id};messagesNextCursor=page.nextCursor;messagesError=""
                }
            }catch(e:CancellationException){throw e}
            catch(e:Exception){if(isCurrent(api,peer.peerId,connected,address))messagesError=e.message.orEmpty().ifBlank{"读取失败，请重试"}}
            finally{if(api===vm.client)messagesLoadingMore=false}
        }
    }

    val currentThread=vm.state.threads.find{it.id==threadId}
        ?:vm.state.projectThreads.values.firstNotNullOfOrNull{project->project.rows.find{it.id==threadId}}
    val workspacePath=currentThread?.projectPath.orEmpty().ifBlank{vm.huddleMemberFor(threadId)?.workspace.orEmpty()}
    val contact=selected?.let{vm.huddleContact(it)}
    val title=contact?.name?:"分工与往来消息"
    fun openContact(id:String){onClose();vm.openThreadById(id)}
    Sheet(title,onClose,stableHeight=true,bodyScrollState=null,contentHorizontalPadding=16.dp){
        Column(Modifier.fillMaxWidth().weight(1f)){
            val peer=selected
            if(peer==null){
                NativeHuddleWorkspaceStatusCard(vm,threadId,workspacePath,::openContact,Modifier.padding(bottom=10.dp))
                Row(Modifier.fillMaxWidth().padding(bottom=8.dp),verticalAlignment=Alignment.CenterVertically){
                    Text(if(peers==null)"正在读取…" else "${peers!!.size} 位联系人",Modifier.weight(1f),fontSize=12.sp,color=NativeMuted)
                    ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新联系人",{refreshTick++},enabled=connected&&!peersLoadingMore,modifier=Modifier.testTag("huddleRefresh"))
                }
                if(peersError.isNotBlank()){
                    Text(peersError,Modifier.fillMaxWidth().padding(vertical=10.dp),fontSize=13.sp,color=MaterialTheme.colors.error)
                    TextButton(onClick={refreshTick++},enabled=connected){Text("重试")}
                }else if(peers==null){
                    Row(Modifier.fillMaxWidth().padding(vertical=18.dp),verticalAlignment=Alignment.CenterVertically){
                        CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp);Text("正在读取联系人…",Modifier.padding(start=10.dp),fontSize=13.sp,color=NativeMuted)
                    }
                }else if(peers!!.isEmpty()){
                    Text("暂无协作联系人",Modifier.fillMaxWidth().padding(vertical=18.dp),fontSize=13.sp,color=NativeMuted)
                }else{
                    LazyColumn(Modifier.weight(1f).fillMaxWidth().testTag("huddlePeerList"),verticalArrangement=Arrangement.spacedBy(6.dp)){
                        items(peers!!,key={it.peerId}){item->
                            Row(Modifier.fillMaxWidth().clip(Radius.Field).background(NativeInk.copy(alpha=.055f)).nativeChatTextClick{selected=item}.padding(horizontal=10.dp,vertical=8.dp).testTag("huddlePeer:${item.peerId}"),verticalAlignment=Alignment.CenterVertically){
                                Column(Modifier.weight(1f)){
                                    val target=vm.huddleContact(item)
                                    val link=target.threadId.isNotBlank()
                                    Text(target.name,Modifier.nativeChatTextClick(enabled=link){openContact(target.threadId)},fontSize=14.sp,fontWeight=FontWeight.SemiBold,color=if(link)NativeAccent else NativeInk,maxLines=1,overflow=TextOverflow.Ellipsis)
                                    Text(item.preview.ifBlank{"（无内容）"},Modifier.padding(top=2.dp),fontSize=13.sp,color=NativeInk,maxLines=2,overflow=TextOverflow.Ellipsis)
                                    val time=nativeRunEndLabel(item.createdAt).ifBlank{item.createdAt.take(16)}
                                    Text(listOfNotNull(time.takeIf{it.isNotBlank()} ,"${item.count} 条").joinToString(" · "),Modifier.padding(top=2.dp),fontSize=11.sp,color=NativeMuted)
                                }
                                Text("›",fontSize=18.sp,color=NativeMuted)
                            }
                        }
                        if(peersNextCursor!=null)item{
                            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.Center){
                                TextButton(onClick={loadOlderPeers()},enabled=!peersLoadingMore&&connected,modifier=Modifier.testTag("huddleLoadOlderPeers")){Text(if(peersLoadingMore)"正在加载…" else "加载更早联系人")}
                            }
                        }
                    }
                }
            }else{
                Row(Modifier.fillMaxWidth().padding(bottom=8.dp),verticalAlignment=Alignment.CenterVertically){
                    TextButton(onClick={selected=null},modifier=Modifier.testTag("huddleBack")){Text("‹ 返回联系人")}
                    Text("${peer.count} 条",Modifier.weight(1f),fontSize=12.sp,color=NativeMuted)
                    if(contact!=null&&contact.threadId.isNotBlank())TextButton(onClick={openContact(contact.threadId)}){Text("打开会话")}
                    ChromeButton(R.drawable.ic_lucide_rotate_cw,"刷新消息",{refreshTick++},enabled=connected&&!messagesLoadingMore,modifier=Modifier.testTag("huddleRefresh"))
                }
                if(messagesError.isNotBlank()&&(messages==null||messages!!.isEmpty())){
                    Text(messagesError,Modifier.fillMaxWidth().padding(vertical=10.dp),fontSize=13.sp,color=MaterialTheme.colors.error)
                    TextButton(onClick={refreshTick++},enabled=connected){Text("重试")}
                }else if(messages==null){
                    Row(Modifier.fillMaxWidth().padding(vertical=18.dp),verticalAlignment=Alignment.CenterVertically){
                        CircularProgressIndicator(Modifier.size(18.dp),strokeWidth=2.dp);Text("正在读取消息…",Modifier.padding(start=10.dp),fontSize=13.sp,color=NativeMuted)
                    }
                }else if(messages!!.isEmpty()){
                    Text("暂无往来消息",Modifier.fillMaxWidth().padding(vertical=18.dp),fontSize=13.sp,color=NativeMuted)
                }else{
                    LazyColumn(Modifier.weight(1f).fillMaxWidth().testTag("huddleMessageList"),reverseLayout=true,verticalArrangement=Arrangement.spacedBy(6.dp)){
                        items(messages!!.asReversed(),key={it.id}){message->
                            val outgoing=message.direction=="outgoing"
                            val sender=if(outgoing)"本会话 → $title" else "$title → 本会话"
                            Row(Modifier.fillMaxWidth(),horizontalArrangement=if(outgoing)Arrangement.End else Arrangement.Start){
                                Column(Modifier.fillMaxWidth(.86f).clip(Radius.Field).background(if(outgoing)NativeInk.copy(alpha=.10f) else NativeInk.copy(alpha=.055f)).padding(horizontal=10.dp,vertical=8.dp).testTag("huddleMessage:${message.id}")){
                                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)){
                                        Text(sender,Modifier.weight(1f).nativeChatTextClick(enabled=!contact?.threadId.isNullOrBlank()){contact?.let{openContact(it.threadId)}},
                                            fontSize=11.sp,fontWeight=FontWeight.SemiBold,color=NativeMuted,maxLines=2,overflow=TextOverflow.Ellipsis)
                                        HuddleKindTag(message.kind)
                                    }
                                    Text(message.text.ifBlank{"（无内容）"},Modifier.fillMaxWidth().padding(top=2.dp),fontSize=13.sp,color=NativeInk)
                                    HuddleReceiptLine(message,Modifier.padding(top=3.dp))
                                }
                            }
                        }
                        if(messagesNextCursor!=null)item{
                            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.Center){
                                TextButton(onClick={loadOlderMessages()},enabled=!messagesLoadingMore&&connected,modifier=Modifier.testTag("huddleLoadOlderMessages")){Text(if(messagesLoadingMore)"正在加载…" else "加载更早消息")}
                            }
                        }
                        if(messagesError.isNotBlank())item{
                            Text(messagesError,Modifier.fillMaxWidth().padding(vertical=6.dp),fontSize=12.sp,color=MaterialTheme.colors.error)
                        }
                    }
                }
            }
        }
    }
}
