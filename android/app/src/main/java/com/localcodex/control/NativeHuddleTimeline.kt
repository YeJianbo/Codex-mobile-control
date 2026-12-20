package com.localcodex.control

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

@Composable
internal fun rememberHuddleTimeline(vm:NativeViewModel,threadId:String,visible:Boolean):List<ChatEvent>{
    val api=vm.client
    val connected by remember(vm){derivedStateOf{vm.state.connected}}
    val active=visible&&vm.uiForeground&&connected&&threadId.isNotBlank()
    val running by remember(vm){derivedStateOf{vm.state.running}}
    var events by remember(threadId,api){mutableStateOf(api?.huddleTimelineCache?.get(threadId)?.events.orEmpty())}
    // Reading a tell does not change the peer's message count or preview.
    val cache=remember(threadId,api){mutableMapOf<String,Pair<NativeHuddleConversationPeer,List<ChatEvent>>>()}
    LaunchedEffect(threadId,api,active,running){
        if(!active||api==null)return@LaunchedEffect
        var cursor=0
        while(isActive){
            try{
                val peers=api.huddleConversationPeers(threadId).peers.map{peer->
                    val contact=vm.huddleContact(peer)
                    peer.copy(threadId=contact.threadId,threadTitle=contact.name)
                }
                val updates=mutableMapOf<String,Pair<NativeHuddleConversationPeer,List<ChatEvent>>>()
                val pending=peers.filter{peer->cache[peer.peerId]?.second?.any{it.huddleMessage?.waitingForRead()==true}==true}
                val refresh=if(pending.isEmpty())null else pending[cursor++%pending.size]
                val changed=peers.filter{it==refresh||cache[it.peerId]?.first!=it}
                for(group in changed.chunked(3)){
                    val results=coroutineScope{
                        group.map{peer->async{
                            try{
                                val page=api.huddleConversationMessages(threadId,peer.peerId,limit=100)
                                val contact=NativeMessageSource("huddle",peer.threadTitle,peer.threadId)
                                peer to page.messages.map{message->
                                    ChatEvent(type="huddle.message",threadId=threadId,eventId="huddle:${message.id}",
                                        title=contact.name,messageSource=contact,text=message.text,createdAt=message.createdAt,
                                        stream=message.direction,status=message.kind,huddleMessage=message)
                                }
                            }catch(e:CancellationException){throw e}
                            catch(_:Exception){null}
                        }}.awaitAll()
                    }
                    results.filterNotNull().forEach{updates[it.first.peerId]=it}
                }
                val removed=cache.keys.retainAll(peers.mapTo(hashSetOf()){it.peerId})
                if(removed||updates.isNotEmpty()||peers.isEmpty()&&events.isNotEmpty()){
                    cache.putAll(updates)
                    if(cache.size==peers.size||events.isEmpty()){
                        events=cache.values.flatMap{it.second}.distinctBy{it.eventId}
                            .sortedBy{it.createdAt.ifBlank{"\uFFFF"}}
                        api.huddleTimelineCache.put(threadId,NativeConversationSnapshot(events,0,false,""))
                    }
                }
            }catch(e:CancellationException){throw e}
            catch(_:Exception){
                // A transient failure must not remove cards already on screen.
            }
            delay(if(running)5_000L else if(cache.values.any{entry->entry.second.any{it.huddleMessage?.waitingForRead()==true}})10_000L else 30_000L)
        }
    }
    return events
}
