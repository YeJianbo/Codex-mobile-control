package com.localcodex.control

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collect
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test

class GatewayClientEventCursorTest {
    private fun client(url: String = "https://192.168.1.50:38457") = GatewayClient(url, "token")

    @Test
    fun explicitLastEventIdParamIsSentExactlyAsPassed() {
        val client = client()
        assertNull(client.buildEventWebSocketRequest().url.queryParameter("lastEventId"))

        val url = client.buildEventWebSocketRequest(lastEventId = "evt-1").url
        assertEquals("evt-1", url.queryParameter("lastEventId"))
        assertEquals("Android", url.queryParameter("device"))

        // The events() flow passes the socket client's remembered raw id
        // explicitly; that snapshot is what lands on the request.
        client.recordLastEventId("evt-remembered")
        assertEquals(
            "evt-remembered",
            client.buildEventWebSocketRequest(lastEventId = client.currentLastEventId()).url.queryParameter("lastEventId"),
        )
        // Without the explicit argument nothing is sent, even with a
        // remembered cursor on the client.
        assertNull(client.buildEventWebSocketRequest().url.queryParameter("lastEventId"))
    }

    @Test
    fun invalidExplicitLastEventIdIsOmittedNotTruncated() {
        val client = client()
        client.recordLastEventId("evt-remembered")
        assertNull(client.buildEventWebSocketRequest(lastEventId = "").url.queryParameter("lastEventId"))
        assertNull(client.buildEventWebSocketRequest(lastEventId = "   ").url.queryParameter("lastEventId"))
        assertNull(
            client.buildEventWebSocketRequest(lastEventId = "e".repeat(513)).url.queryParameter("lastEventId"),
        )
        val maxId = "e".repeat(NativeEventCursor.MAX_LAST_EVENT_ID_LENGTH)
        assertEquals(
            maxId,
            client.buildEventWebSocketRequest(lastEventId = maxId).url.queryParameter("lastEventId"),
        )
    }

    @Test
    fun cursorIsUrlEncodedInRequest() {
        val client = client()
        assertEquals(
            "evt/with space+?&=1",
            client.buildEventWebSocketRequest(lastEventId = "evt/with space+?&=1").url.queryParameter("lastEventId"),
        )
    }

    @Test
    fun blankAndOversizedIdsNeverReplaceCursorAndValidIdsStayRaw() {
        val client = client()
        client.recordLastEventId("evt-keep")
        client.recordLastEventId("")
        client.recordLastEventId("   ")
        assertEquals("evt-keep", client.currentLastEventId())

        // Valid ids are stored exactly, never trimmed or truncated.
        client.recordLastEventId(" evt-raw ")
        assertEquals(" evt-raw ", client.currentLastEventId())

        val maxId = "e".repeat(NativeEventCursor.MAX_LAST_EVENT_ID_LENGTH)
        client.recordLastEventId(maxId)
        assertEquals(maxId, client.currentLastEventId())

        client.recordLastEventId("e".repeat(NativeEventCursor.MAX_LAST_EVENT_ID_LENGTH + 1))
        assertEquals(maxId, client.currentLastEventId())
    }

    @Test
    fun forkCursorIsIndependentMainAndSideDoNotAdvanceEachOther() {
        val main = client()
        main.recordLastEventId("evt-main")
        val side = main.forkEventClient()
        assertEquals("", side.currentLastEventId())

        side.recordLastEventId("evt-side")
        assertEquals("evt-main", main.currentLastEventId())

        main.recordLastEventId("evt-main-later")
        assertEquals("evt-side", side.currentLastEventId())
    }

    @Test
    fun publishEventKeepsCoordinatorCursorWithoutAdvancingSocketCursor() {
        val coordinator = SharedGatewayCoordinator()
        val binding = ConnectionBinding(address = "https://192.168.1.50:38457", token = "t1")
        val generation = coordinator.acquireForeground(binding)
        val client = coordinator.transport(binding, binding.address)

        val event = ChatEvent(type = "turn.completed", threadId = "thread-1", eventId = "evt-9")
        assertTrue(coordinator.publishEvent(generation, client, event))
        assertFalse(coordinator.publishEvent(generation, client, event))
        // The coordinator keeps its own prefixed dedup cursor; the socket
        // replay cursor advances only on delivery to the client's collector.
        assertEquals("id:evt-9", coordinator.state.value.lastCursor)
        assertEquals("", client.currentLastEventId())
    }

    @Test
    fun cursorAdvancesOnlyWhenFrameIsDeliveredNotWhenQueued() = runBlocking {
        val cursor = NativeEventCursor()
        val connected = CompletableDeferred<Pair<(String) -> Boolean, (Throwable?) -> Unit>>()
        val firstReceived = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val disconnected = CompletableDeferred<Unit>()
        val values = mutableListOf<String>()
        val collector = launch(Dispatchers.Default) {
            socketEvents<String>(
                discardPendingOnClose = true,
                onDelivered = { cursor.record(it) },
            ) { emit, finish -> connected.complete(emit to finish); { disconnected.complete(Unit); Unit } }
                .collect { event ->
                    values.add(event)
                    if (event == "evt-1") { firstReceived.complete(Unit); release.await() }
                }
        }
        try {
            val (emit, finish) = withTimeout(2000) { connected.await() }
            assertTrue(emit("evt-1"))
            withTimeout(2000) { firstReceived.await() }
            // evt-1 was handed to the collector; evt-2/evt-3 are only queued.
            assertEquals("evt-1", cursor.lastEventId)
            assertTrue(emit("evt-2"))
            assertTrue(emit("evt-3"))
            assertEquals("evt-1", cursor.lastEventId)

            finish(null)
            withTimeout(2000) { disconnected.await() }
            release.complete(Unit)
            withTimeout(2000) { collector.join() }

            // discardPendingOnClose dropped evt-2/evt-3 undelivered, so the
            // cursor must not skip them: a resume from evt-1 replays them.
            assertEquals(listOf("evt-1"), values)
            assertEquals("evt-1", cursor.lastEventId)
        } finally {
            release.complete(Unit)
            collector.cancelAndJoin()
        }
    }

    @Test
    fun resumeQueueHoldsWholeReplayRingWithoutOverflow() = runBlocking {
        assertTrue(RESUME_SOCKET_EVENT_BUFFER_CAPACITY >= 1000)
        val cursor = NativeEventCursor()
        val connected = CompletableDeferred<(String) -> Boolean>()
        val firstReceived = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val drained = CompletableDeferred<Unit>()
        var overflows = 0
        val values = mutableListOf<String>()
        val collector = launch(Dispatchers.Default) {
            socketEvents<String>(
                onBufferOverflow = { overflows++ },
                onDelivered = { cursor.record(it) },
                bufferCapacity = RESUME_SOCKET_EVENT_BUFFER_CAPACITY,
            ) { emit, _ -> connected.complete(emit); {} }
                .collect { event ->
                    values.add(event)
                    if (event == "evt-0") { firstReceived.complete(Unit); release.await() }
                    if (event == "evt-1000") drained.complete(Unit)
                }
        }
        try {
            val emit = withTimeout(2000) { connected.await() }
            assertTrue(emit("evt-0"))
            withTimeout(2000) { firstReceived.await() }
            // The gateway ring holds 1000 recent events; a resume while the
            // collector is stalled can queue all of them without overflow.
            for (index in 1..1000) assertTrue(emit("evt-$index"))
            assertEquals(0, overflows)
            assertEquals("evt-0", cursor.lastEventId)

            release.complete(Unit)
            withTimeout(5000) { drained.await() }
            assertEquals(1001, values.size)
            assertEquals("evt-1000", cursor.lastEventId)
            assertEquals(0, overflows)
        } finally {
            release.complete(Unit)
            collector.cancelAndJoin()
        }
    }

    @Test
    fun sameBindingReconnectRetainsCursorAddressOrIdentitySwitchClearsIt() {
        val coordinator = SharedGatewayCoordinator()
        val binding = ConnectionBinding(address = "https://192.168.1.50:38457", token = "t1")
        coordinator.acquireForeground(binding)
        val client = coordinator.transport(binding, binding.address)
        client.recordLastEventId("evt-1")

        // Same account, new foreground acquisition: same transport, cursor kept.
        coordinator.acquireForeground(binding)
        assertSame(client, coordinator.transport(binding, binding.address))
        assertEquals("evt-1", client.currentLastEventId())
        assertEquals(
            "evt-1",
            client.buildEventWebSocketRequest(lastEventId = client.currentLastEventId()).url.queryParameter("lastEventId"),
        )

        // Login identity switch under the same address clears the old cursor.
        val otherIdentity = binding.copy(token = "t2")
        coordinator.acquireForeground(otherIdentity)
        assertEquals("", client.currentLastEventId())
        assertEquals("", coordinator.state.value.lastCursor)
        val replacement = coordinator.transport(otherIdentity, otherIdentity.address)
        assertNotSame(client, replacement)
        assertEquals("", replacement.currentLastEventId())

        // Address switch clears it too.
        replacement.recordLastEventId("evt-2")
        val otherAddress = otherIdentity.copy(address = "https://192.168.1.60:38457")
        coordinator.acquireForeground(otherAddress)
        assertEquals("", replacement.currentLastEventId())
    }

    @Test
    fun tokenUpdateAndRevocationClearCursor() {
        val coordinator = SharedGatewayCoordinator()
        val binding = ConnectionBinding(address = "https://192.168.1.50:38457", token = "t1")
        val generation = coordinator.acquireForeground(binding)
        val client = coordinator.transport(binding, binding.address)
        assertTrue(
            coordinator.publishEvent(
                generation, client,
                ChatEvent(type = "turn.completed", threadId = "thread-1", eventId = "evt-0"),
            ),
        )
        client.recordLastEventId("evt-1")
        assertEquals("id:evt-0", coordinator.state.value.lastCursor)

        coordinator.updateBindingToken(generation, binding.withToken("t2"))
        assertEquals("", client.currentLastEventId())
        assertEquals("", coordinator.state.value.lastCursor)
        assertEquals(0, coordinator.transportCount())

        val next = coordinator.transport(binding.withToken("t2"), binding.address)
        next.recordLastEventId("evt-2")
        coordinator.revokeCredentials("unauthorized")
        assertEquals("", next.currentLastEventId())
        assertEquals("", coordinator.state.value.lastCursor)
    }

    @Test
    fun unsafeClientDisablesRedirectsPinnedAndDefaultKeepTheirs() {
        fun httpOf(client: GatewayClient): OkHttpClient {
            val field = GatewayClient::class.java.getDeclaredField("http")
            field.isAccessible = true
            return field.get(client) as OkHttpClient
        }
        val local = "https://192.168.1.50:38457"

        val unsafe = httpOf(GatewayClient(local, "token", trustSelfSigned = true))
        assertFalse(unsafe.followRedirects)
        assertFalse(unsafe.followSslRedirects)

        val default = httpOf(GatewayClient("https://public.example.com", "token", trustSelfSigned = true))
        assertTrue(default.followRedirects)
        assertTrue(default.followSslRedirects)

        val pinned = httpOf(GatewayClient(local, "token", certificateSha256 = "a".repeat(64)))
        assertTrue(pinned.followRedirects)
        assertTrue(pinned.followSslRedirects)
    }

    @Test
    fun unsafeTlsAllowedOnlyForLoopbackRfc1918AndLocalNames() {
        val allowed = listOf(
            "https://10.0.0.5:38457",
            "https://10.255.255.255",
            "https://172.16.0.1",
            "https://172.31.255.255:38457",
            "https://192.168.1.50:38457",
            "https://192.168.0.0",
            "https://my-pc.local:38457",
            "https://pc.local.",
            "https://localhost:38457",
            "https://127.0.0.1:38457",
            "https://127.5.0.1",
            "https://[::1]:38457",
            "192.168.1.50:38457",
        )
        allowed.forEach { assertTrue("expected allowed: $it", nativeUnsafeTlsHostAllowed(it)) }

        val rejected = listOf(
            "https://8.8.8.8",
            "https://172.15.0.1",
            "https://172.32.0.1",
            "https://192.169.1.1",
            "https://11.0.0.1",
            "https://100.64.0.1",
            "https://example.com",
            "https://public.example.com",
            "https://192.168.1.1.evil.com",
            "https://evil192.168.1.1.com",
            "https://local",
            "https://.local",
            "https://999.168.1.1",
            "https://010.0.0.1",
            "https://127.1",
            "https://2130706433",
            "",
        )
        rejected.forEach { assertFalse("expected rejected: $it", nativeUnsafeTlsHostAllowed(it)) }
    }

    @Test
    fun unsafeTlsRequiresTrustSelfSignedAndNoPinnedCertificate() {
        val local = "https://192.168.1.50:38457"
        val pub = "https://public.example.com"
        val pinned = "a".repeat(64)
        assertTrue(nativeUsesUnsafeTls(trustSelfSigned = true, baseUrl = local))
        assertFalse(nativeUsesUnsafeTls(trustSelfSigned = false, baseUrl = local))
        assertFalse(nativeUsesUnsafeTls(trustSelfSigned = true, baseUrl = pub))
        assertFalse(nativeUsesUnsafeTls(trustSelfSigned = true, baseUrl = local, certificateSha256 = pinned))

        // Construction stays safe for every combination: a public host with
        // trustSelfSigned falls back to verified TLS instead of trust-all.
        GatewayClient(pub, "token", trustSelfSigned = true)
        GatewayClient(local, "token", trustSelfSigned = true)
    }
}
