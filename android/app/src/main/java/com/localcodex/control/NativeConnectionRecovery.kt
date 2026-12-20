package com.localcodex.control

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** One restart cancels discovery, HTTP probes and the socket before starting its replacement. */
internal suspend fun runNativeConnectionAttempt(restart:ReceiveChannel<Unit>,block:suspend CoroutineScope.()->Unit):Boolean=coroutineScope {
    var restarted=false
    val attempt=launch(start=CoroutineStart.LAZY,block=block)
    val watcher=launch(start=CoroutineStart.UNDISPATCHED){
        restart.receive()
        restarted=true
        attempt.cancel()
    }
    try{attempt.start();attempt.join();restarted}finally{watcher.cancel();attempt.cancel()}
}

internal suspend fun probeNativeConnection(timeoutMillis:Long,send:()->Boolean,reply:Deferred<Boolean>,graceMillis:Long=0,freshTraffic:()->Boolean):Boolean {
    if(!send())return false
    if(withTimeoutOrNull(timeoutMillis){reply.await()}==true||freshTraffic())return true
    if(graceMillis<=0||reply.isCompleted)return false
    return withTimeoutOrNull(graceMillis){reply.await()}==true||freshTraffic()
}

/** Seed from the actual network, so offline startup is distinct from a duplicate callback. */
internal class NativeNetworkHandover<T>(initial:T?) {
    private var current:T?=initial
    fun available(network:T):Boolean {
        val changed=current!=network
        current=network
        return changed
    }
    fun lost(network:T){if(current==network)current=null}
}

/*
 * Adapted from T3 Code (packages/client-runtime/src/connection/supervisor.ts)
 * Copyright (c) 2026 T3 Tools Inc. - MIT License
 */
internal fun nativeReconnectDelayMs(
    attempts: Int,
    foreground: Boolean,
    firstSessionLoss: Boolean = false,
    jitter: Double = Math.random(),
): Long {
    val unit = jitter.coerceIn(0.0, 1.0)
    if (firstSessionLoss && attempts <= 1) {
        return kotlin.math.round(250.0 * (0.5 + unit / 2.0)).toLong().coerceAtLeast(100L)
    }
    val step = (attempts - 1).coerceIn(0, 8)
    val maxDelay = if (foreground) 30_000L else 300_000L
    val base = (1000L * (1L shl step)).coerceAtMost(maxDelay)
    // ±25% 抖动，避免网关重启后大量客户端同一时间重连
    return kotlin.math.round(base * (0.75 + 0.5 * unit)).toLong().coerceIn(250L, maxDelay)
}
