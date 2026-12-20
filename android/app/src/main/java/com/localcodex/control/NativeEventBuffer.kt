package com.localcodex.control

import androidx.compose.runtime.mutableStateListOf
import java.util.ArrayDeque

/** Publish immutable snapshots while sharing the unchanged part of streaming history. */
internal class NativeEventBuffer {
    private val events=mutableStateListOf<ChatEvent>()
    private val userStarts=ArrayDeque<Int>()
    private var source:List<ChatEvent>?=null
    private var firstIndex=0

    fun onEventsChanged(value:List<ChatEvent>){
        if(source===value)return
        source=null;events.clear();userStarts.clear();firstIndex=0
    }

    fun append(previous:List<ChatEvent>,event:ChatEvent,limit:Int=5000):List<ChatEvent>{
        if(source!==previous){
            onEventsChanged(previous)
            events.addAll(previous)
            previous.forEachIndexed{index,row->if(row.type=="user.message")userStarts.addLast(index)}
        }
        if(event.type=="user.message")userStarts.addLast(firstIndex+events.size)
        events.add(event)
        if(events.size>limit){
            val threshold=firstIndex+events.size-limit
            var start=firstIndex
            while(userStarts.isNotEmpty()&&userStarts.first<=threshold)start=userStarts.removeFirst()
            if(start>firstIndex){events.removeRange(0,start-firstIndex);firstIndex=start}
        }
        // A single long turn has no later user.message boundary; normal exchange
        // trimming therefore never fires and the list grows without bound. Keep
        // the turn's user.message head and cut the oldest body chunk at a hard cap.
        val hardCap=(limit*2).coerceAtLeast(limit+1)
        if(events.size>hardCap){
            val target=events.size-limit
            val keepHead=if(events.isNotEmpty()&&events[0].type=="user.message")1 else 0
            val dropEnd=(keepHead+target).coerceAtMost(events.size)
            val dropCount=dropEnd-keepHead
            if(dropCount>0){
                events.removeRange(keepHead,dropEnd)
                firstIndex+=dropCount
                userStarts.clear()
                events.forEachIndexed{index,row->if(row.type=="user.message")userStarts.addLast(firstIndex+index)}
            }
        }
        return events.toList().also{source=it}
    }
}
