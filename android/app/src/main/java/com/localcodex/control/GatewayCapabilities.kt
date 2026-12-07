package com.localcodex.control

/**
 * Single decode point for gateway capabilities and protocol compatibility
 * (A4). Views and controllers must ask here instead of re-parsing the raw
 * capability list or re-hardcoding protocol gates.
 */
object GatewayCapabilities {
    /** Highest protocol the client speaks; gates must use this, not literals. */
    const val ANDROID_PROTOCOL_MAX = 1

    const val BEARER_WS = "ws-bearer-auth"
    const val FOREGROUND_WS_PROBE = "foreground-websocket-probe"

    /** The gateway refuses older clients via minAndroidProtocolVersion; a
     * candidate route is usable only when its floor is within our range. */
    fun compatible(health: GatewayHealth): Boolean =
        health.ok && health.minAndroidProtocolVersion <= ANDROID_PROTOCOL_MAX

    fun bearerWs(health: GatewayHealth): Boolean = BEARER_WS in health.capabilities
    fun has(health: GatewayHealth, capability: String): Boolean = capability in health.capabilities
}

/**
 * Event-id semantics shared by the timeline, dedupe and history boundaries:
 * native history replays carry a `*-history:` prefix and never own a scoped
 * item id, so itemId-based keys must skip them.
 */
object EventIdSemantics {
    private val HISTORY_PREFIXES = listOf("history:", "zcode-history:", "deepseek-history:", "agy-dt-")

    fun isHistory(eventId: String): Boolean = HISTORY_PREFIXES.any(eventId::startsWith)
    fun isHistoryItem(itemId: String): Boolean = itemId.startsWith("history:")
    /** The item key an event groups by, or null for history rows without one. */
    fun scopedItem(event: ChatEvent): String? =
        event.itemId.takeIf { it.isNotBlank() && !isHistoryItem(it) }
}
