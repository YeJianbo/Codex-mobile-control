package com.localcodex.control

import okhttp3.Dispatcher
import okhttp3.OkHttpClient

// Share TLS, signing, pooling and heartbeat settings. History/file reads must
// not occupy the dispatcher needed to establish/check the event connection or
// recover a submission receipt after reconnecting. The dedicated connection
// dispatcher is shared process-wide so per-client transports do not each spawn
// a new executor that is never shut down.
private val connectionDispatchers=java.util.concurrent.atomic.AtomicReference(Dispatcher())
internal fun OkHttpClient.connectionTransport():OkHttpClient {
    var dispatcher=connectionDispatchers.get()
    if(dispatcher.executorService.isShutdown){
        val replacement=Dispatcher()
        if(connectionDispatchers.compareAndSet(dispatcher,replacement))dispatcher=replacement
        else dispatcher=connectionDispatchers.get()
    }
    return newBuilder().dispatcher(dispatcher).build()
}

internal fun OkHttpClient.requestTransport(connection:OkHttpClient,method:String,path:String):OkHttpClient {
    val route=path.substringBefore('?')
    return if(method=="GET"&&route.startsWith("/api/threads/")&&route.endsWith("/submission"))connection else this
}
