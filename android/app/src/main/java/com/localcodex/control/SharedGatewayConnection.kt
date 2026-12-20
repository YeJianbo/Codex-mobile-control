package com.localcodex.control

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

internal enum class ConnectionOwner {
    NONE,
    FOREGROUND_UI,
    BACKGROUND_MONITOR,
}

internal data class ConnectionBinding(
    val address: String,
    val publicUrl: String = "",
    val remotePassword: String = "",
    val token: String = "",
    val certificateSha256: String = "",
    val route: ConnectionRoute = ConnectionRoute.AUTO,
) {
    val isConfigured: Boolean
        get() = address.isNotBlank() && token.isNotBlank()

    fun withToken(nextToken: String): ConnectionBinding =
        if (nextToken == token) this else copy(token = nextToken)
}

internal data class SharedConnectionState(
    val owner: ConnectionOwner = ConnectionOwner.NONE,
    val binding: ConnectionBinding? = null,
    val activeRoute: String = "",
    val generation: Long = 0L,
    val connected: Boolean = false,
    val capabilities: Set<String> = emptySet(),
    val focusThreadId: String = "",
    val lastCursor: String = "",
    val explicitDisconnect: Boolean = false,
    val credentialsRevoked: Boolean = false,
    val uiForeground: Boolean = true,
)

internal data class SharedGatewayEvent(
    val generation: Long,
    val binding: ConnectionBinding?,
    val activeRoute: String,
    val client: GatewayClient?,
    val event: ChatEvent,
    val cursor: String,
)

/**
 * Process-level coordinator that keeps one owner and one shared WebSocket transport
 * across the foreground UI ViewModel and background NotificationMonitorService.
 */
internal open class SharedGatewayCoordinator {
    private val lock = Any()
    private val transportCache = ConcurrentHashMap<String, GatewayClient>()
    private val seenCursors = LinkedHashSet<String>()
    private val foregroundNotifiedKeys = LinkedHashSet<String>()

    private val stateFlow = MutableStateFlow(SharedConnectionState())
    val state: StateFlow<SharedConnectionState> = stateFlow.asStateFlow()

    private val eventFlow = MutableSharedFlow<SharedGatewayEvent>(
        replay = 0,
        extraBufferCapacity = 256,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    // High-frequency streaming frames get their own buffer so a fast reply can
    // never evict approval/completion/lifecycle events needed by notifications.
    private val streamingFlow = MutableSharedFlow<SharedGatewayEvent>(
        replay = 0,
        extraBufferCapacity = 256,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    val events: SharedFlow<SharedGatewayEvent> = eventFlow.asSharedFlow()
    val streamingEvents: SharedFlow<SharedGatewayEvent> = streamingFlow.asSharedFlow()

    @Volatile
    private var currentClient: GatewayClient? = null

    fun transport(
        binding: ConnectionBinding,
        candidate: String,
        createClient: (String, ConnectionBinding) -> GatewayClient = { url, b ->
            val isPublic = url == b.publicUrl.trim().trimEnd('/') && b.publicUrl.isNotBlank()
            GatewayClient(
                baseUrl = url,
                token = b.token,
                remotePassword = if (isPublic) b.remotePassword else "",
                certificateSha256 = if (isPublic) "" else b.certificateSha256,
                useDeviceCertificate = true,
            )
        },
    ): GatewayClient {
        val isPublic = candidate == binding.publicUrl.trim().trimEnd('/') && binding.publicUrl.isNotBlank()
        val key = buildString {
            append(candidate.trimEnd('/'))
            append('|')
            append(binding.token)
            append('|')
            append(if (isPublic) binding.remotePassword else "")
            append('|')
            append(if (isPublic) "" else binding.certificateSha256.lowercase())
        }
        return transportCache.getOrPut(key) { createClient(candidate, binding) }
    }

    fun transportCount(): Int = transportCache.size

    private fun clearTransportCursors() {
        transportCache.values.forEach { it.clearLastEventId() }
        currentClient?.clearLastEventId()
    }

    private fun discardTransportsLocked() {
        clearTransportCursors()
        val clients = transportCache.values.toList()
        transportCache.clear()
        if (clients.any { it === currentClient }) currentClient = null
        clients.forEach { runCatching { it.close() } }
    }

    fun clearTransports() {
        synchronized(lock) {
            discardTransportsLocked()
            currentClient = null
        }
    }

    internal fun resetForTest() {
        synchronized(lock) {
            discardTransportsLocked()
            currentClient = null
            seenCursors.clear()
            foregroundNotifiedKeys.clear()
            stateFlow.value = SharedConnectionState()
        }
    }

    fun acquireForeground(binding: ConnectionBinding, focusThreadId: String = ""): Long {
        synchronized(lock) {
            val prev = stateFlow.value
            val bindingChanged = prev.binding != binding
            if (bindingChanged) {
                seenCursors.clear()
                foregroundNotifiedKeys.clear()
                discardTransportsLocked()
                currentClient = null
            }
            val nextGen = prev.generation + 1L
            stateFlow.value = SharedConnectionState(
                owner = ConnectionOwner.FOREGROUND_UI,
                binding = binding,
                activeRoute = if (bindingChanged) "" else prev.activeRoute,
                generation = nextGen,
                connected = false,
                capabilities = if (bindingChanged) emptySet() else prev.capabilities,
                focusThreadId = focusThreadId,
                lastCursor = if (bindingChanged) "" else prev.lastCursor,
                explicitDisconnect = false,
                credentialsRevoked = false,
                uiForeground = prev.uiForeground,
            )
            return nextGen
        }
    }

    fun updateBindingToken(generation: Long, updated: ConnectionBinding) {
        synchronized(lock) {
            val cur = stateFlow.value
            if (cur.generation != generation) return
            // A token change is a login-identity change: replay cursors from
            // the old token must not be sent under the new one.
            discardTransportsLocked()
            seenCursors.clear()
            foregroundNotifiedKeys.clear()
            stateFlow.value = cur.copy(binding = updated, credentialsRevoked = false, lastCursor = "")
        }
    }

    fun tryAcquireBackground(binding: ConnectionBinding): Long? {
        synchronized(lock) {
            val cur = stateFlow.value
            if (!binding.isConfigured) return null
            if (cur.owner == ConnectionOwner.FOREGROUND_UI) return null
            if (cur.credentialsRevoked && cur.binding == binding) return null
            if (cur.explicitDisconnect && cur.binding == binding) return null
            val bindingChanged = cur.binding != binding
            if (bindingChanged) {
                seenCursors.clear()
                foregroundNotifiedKeys.clear()
                discardTransportsLocked()
                currentClient = null
            }
            val nextGen = cur.generation + 1L
            stateFlow.value = cur.copy(
                owner = ConnectionOwner.BACKGROUND_MONITOR,
                binding = binding,
                activeRoute = if (bindingChanged) "" else cur.activeRoute,
                generation = nextGen,
                connected = false,
                explicitDisconnect = false,
                credentialsRevoked = false,
            )
            return nextGen
        }
    }

    fun canRunBackgroundReconnect(binding: ConnectionBinding, expectedGeneration: Long? = null): Boolean {
        val cur = stateFlow.value
        if (cur.owner == ConnectionOwner.FOREGROUND_UI) return false
        if (expectedGeneration != null && cur.generation != expectedGeneration) return false
        if (cur.credentialsRevoked && cur.binding == binding) return false
        if (cur.explicitDisconnect && cur.binding == binding) return false
        return binding.isConfigured
    }

    fun updateConnection(
        generation: Long,
        activeRoute: String,
        connected: Boolean,
        capabilities: Set<String> = stateFlow.value.capabilities,
        client: GatewayClient? = currentClient,
    ) {
        synchronized(lock) {
            val cur = stateFlow.value
            if (cur.generation != generation) return
            currentClient = if (connected) client else null
            stateFlow.value = cur.copy(
                activeRoute = activeRoute,
                connected = connected,
                capabilities = capabilities,
            )
        }
    }

    fun updateUiForeground(visible: Boolean, focusThreadId: String? = null) {
        synchronized(lock) {
            val cur = stateFlow.value
            stateFlow.value = cur.copy(
                uiForeground = visible,
                focusThreadId = focusThreadId ?: cur.focusThreadId,
            )
        }
    }

    fun updateFocusThread(threadId: String) {
        synchronized(lock) {
            val cur = stateFlow.value
            if (cur.focusThreadId == threadId) return
            stateFlow.value = cur.copy(focusThreadId = threadId)
        }
    }

    fun releaseForeground(explicitDisconnect: Boolean, expectedGeneration: Long? = null) {
        synchronized(lock) {
            val cur = stateFlow.value
            if (cur.owner != ConnectionOwner.FOREGROUND_UI) return
            // A stale owner (ViewModel recreated while a new one already
            // acquired) must not wipe the new owner's foreground claim.
            if (expectedGeneration != null && cur.generation != expectedGeneration) return
            currentClient = null
            stateFlow.value = cur.copy(
                owner = ConnectionOwner.NONE,
                connected = false,
                activeRoute = "",
                generation = cur.generation + 1L,
                explicitDisconnect = explicitDisconnect,
            )
        }
    }

    fun releaseBackground(generation: Long) {
        synchronized(lock) {
            val cur = stateFlow.value
            if (cur.owner != ConnectionOwner.BACKGROUND_MONITOR || cur.generation != generation) return
            currentClient = null
            stateFlow.value = cur.copy(
                owner = ConnectionOwner.NONE,
                connected = false,
                activeRoute = "",
                generation = cur.generation + 1L,
            )
        }
    }

    fun revokeCredentials(reason: String = "credentials_revoked") {
        synchronized(lock) {
            val cur = stateFlow.value
            val client = currentClient
            val clients = transportCache.values.toList()
            clearTransportCursors()
            currentClient = null
            transportCache.clear()
            seenCursors.clear()
            foregroundNotifiedKeys.clear()
            client?.markEventDisconnect(reason)
            client?.close()
            clients.filter { it !== client }.forEach { runCatching { it.close() } }
            stateFlow.value = SharedConnectionState(
                owner = ConnectionOwner.NONE,
                binding = cur.binding,
                activeRoute = "",
                generation = cur.generation + 1L,
                connected = false,
                capabilities = emptySet(),
                focusThreadId = "",
                lastCursor = "",
                explicitDisconnect = true,
                credentialsRevoked = true,
                uiForeground = cur.uiForeground,
            )
        }
    }

    fun markForegroundNotified(noticeKey: String) {
        if (noticeKey.isBlank()) return
        synchronized(lock) {
            if (foregroundNotifiedKeys.size >= MAX_SEEN_CURSORS) {
                foregroundNotifiedKeys.remove(foregroundNotifiedKeys.first())
            }
            foregroundNotifiedKeys.add(noticeKey)
        }
    }

    fun wasForegroundNotified(noticeKey: String): Boolean {
        if (noticeKey.isBlank()) return false
        synchronized(lock) {
            return noticeKey in foregroundNotifiedKeys
        }
    }

    /**
     * Publishes a gateway event onto the process bus with cursor deduplication.
     * Returns true if published to subscribers; returns false if dropped due to stale
     * generation or duplicate cursor. Streaming delta events bypass cursor dedup.
     */
    fun publishEvent(generation: Long, client: GatewayClient?, event: ChatEvent): Boolean {
        val cursor = computeCursor(event)
        val emitted = synchronized(lock) {
            val cur = stateFlow.value
            if (cur.generation != generation) return false
            // The coordinator keeps only its own dedup cursor here; each
            // socket client's replay cursor advances on delivery to its
            // own Flow collector, never from this shared bus.
            if (!event.replayed && event.type !in NON_CURSOR_EVENT_TYPES && cursor.isNotBlank()) {
                if (!recordCursorLocked(cursor)) {
                    return false
                }
                stateFlow.value = cur.copy(lastCursor = cursor)
            }
            SharedGatewayEvent(
                generation = generation,
                binding = cur.binding,
                activeRoute = cur.activeRoute,
                client = client,
                event = event,
                cursor = cursor,
            )
        }
        if (event.type in STREAMING_EVENT_TYPES) streamingFlow.tryEmit(emitted) else eventFlow.tryEmit(emitted)
        return true
    }

    private fun recordCursorLocked(cursor: String): Boolean {
        if (cursor in seenCursors) return false
        if (seenCursors.size >= MAX_SEEN_CURSORS) {
            seenCursors.remove(seenCursors.first())
        }
        seenCursors.add(cursor)
        return true
    }

    fun activeClient(): GatewayClient? = currentClient

    companion object {
        private const val MAX_SEEN_CURSORS = 512
        private val STREAMING_EVENT_TYPES = setOf(
            "message.delta",
            "reasoning.summary",
            "tool.output",
            "terminal.output",
        )
        private val NON_CURSOR_EVENT_TYPES = STREAMING_EVENT_TYPES + setOf(
            "connection.opened",
            "connection.closed",
            "connection.failed",
        )

        fun computeCursor(event: ChatEvent): String {
            if (event.eventId.isNotBlank()) return "id:${event.eventId}"
            if (event.type in NON_CURSOR_EVENT_TYPES) return ""
            return listOf(
                event.type,
                event.threadId,
                event.turnId,
                event.approvalId,
                event.requestId,
                event.status,
                event.createdAt,
            ).joinToString("|")
        }
    }
}

internal object ProcessGatewayCoordinator : SharedGatewayCoordinator()
