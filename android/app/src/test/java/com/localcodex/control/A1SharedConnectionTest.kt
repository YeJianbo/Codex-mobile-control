package com.localcodex.control

import kotlinx.coroutines.async
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class A1SharedConnectionTest {
    private val sampleBinding = ConnectionBinding(
        address = "https://192.168.1.50:38457",
        publicUrl = "https://public.example.com",
        remotePassword = "fixture-password",
        token = "fixture-token-v1",
        certificateSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        route = ConnectionRoute.AUTO,
    )

    @Test
    fun foregroundAcquiresOwnershipBlocksDuplicateBackgroundSocketAndSharesTransport() = runBlocking {
        val coordinator = SharedGatewayCoordinator()
        var factoryCalls = 0

        val fgGen = coordinator.acquireForeground(sampleBinding, focusThreadId = "thread-1")
        assertEquals(ConnectionOwner.FOREGROUND_UI, coordinator.state.value.owner)
        assertEquals("thread-1", coordinator.state.value.focusThreadId)

        // Same binding + candidate reuses cached GatewayClient transport.
        val c1 = coordinator.transport(sampleBinding, sampleBinding.address) { url, b ->
            factoryCalls++
            GatewayClient(url, b.token)
        }
        val c2 = coordinator.transport(sampleBinding, sampleBinding.address) { url, b ->
            factoryCalls++
            GatewayClient(url, b.token)
        }
        assertSame(c1, c2)
        assertEquals(1, factoryCalls)
        assertEquals(1, coordinator.transportCount())

        // Parallel background monitor must NOT acquire a second WebSocket while foreground owns it.
        assertNull(coordinator.tryAcquireBackground(sampleBinding))
        assertFalse(coordinator.canRunBackgroundReconnect(sampleBinding))

        // Shared event stream delivers published non-duplicate events to background observers.
        coordinator.updateConnection(fgGen, sampleBinding.address, connected = true, capabilities = setOf("focused-thread-stream"), client = c1)
        val collected = async { coordinator.events.take(2).toList() }
        // Yield to ensure subscription is active
        kotlinx.coroutines.yield()

        val e1 = ChatEvent(type = "turn.completed", threadId = "thread-1", status = "completed", eventId = "evt-100", createdAt = "2026-11-18T00:00:00Z")
        val e2 = ChatEvent(type = "approval.requested", threadId = "thread-2", approvalId = "apr-1", approvalType = "command", eventId = "evt-101")
        assertTrue(coordinator.publishEvent(fgGen, c1, e1))
        // Duplicate cursor (same eventId) is rejected on replay/re-delivery, never duplicated!
        assertFalse(coordinator.publishEvent(fgGen, c1, e1))
        // Delta streaming frames bypass cursor deduplication.
        assertTrue(coordinator.publishEvent(fgGen, c1, e2))

        val delivered = collected.await()
        assertEquals(listOf("evt-100", "evt-101"), delivered.map { it.event.eventId })
        assertEquals("id:evt-101", coordinator.state.value.lastCursor)
        assertSame(c1, delivered[0].client)
    }

    @Test
    fun backgroundTakeoverWhenUiUnmountedYieldsImmediatelyWhenForegroundConnects() {
        val coordinator = SharedGatewayCoordinator()

        val bgGen = coordinator.tryAcquireBackground(sampleBinding)
        assertNotNull(bgGen)
        assertEquals(ConnectionOwner.BACKGROUND_MONITOR, coordinator.state.value.owner)
        assertTrue(coordinator.canRunBackgroundReconnect(sampleBinding, bgGen))

        // Foreground connects on the same process: ownership transfers and background generation expires.
        val fgGen = coordinator.acquireForeground(sampleBinding, focusThreadId = "thread-abc")
        assertNotEquals(bgGen, fgGen)
        assertEquals(ConnectionOwner.FOREGROUND_UI, coordinator.state.value.owner)
        assertFalse(coordinator.canRunBackgroundReconnect(sampleBinding, bgGen))

        // Foreground/background visibility toggle keeps generation & binding intact.
        coordinator.updateUiForeground(false, "thread-abc")
        assertEquals(fgGen, coordinator.state.value.generation)
        assertFalse(coordinator.state.value.uiForeground)
        coordinator.updateUiForeground(true, "thread-abc")
        assertEquals(fgGen, coordinator.state.value.generation)
        assertTrue(coordinator.state.value.uiForeground)

        // Foreground notice deduplication prevents background duplicate alerts.
        coordinator.markForegroundNotified("turn:evt-200")
        assertTrue(coordinator.wasForegroundNotified("turn:evt-200"))
        assertFalse(coordinator.wasForegroundNotified("turn:evt-201"))
    }

    @Test
    fun disconnectRevocationAndRouteChangePreventReconnectStormsAndCleanState() {
        val coordinator = SharedGatewayCoordinator()
        val fgGen = coordinator.acquireForeground(sampleBinding, "thread-1")
        val c1 = coordinator.transport(sampleBinding, sampleBinding.address)
        coordinator.updateConnection(fgGen, sampleBinding.address, connected = true, client = c1)

        // Explicit user disconnect blocks background auto-reconnect on the same binding until cleared or reconnected.
        coordinator.releaseForeground(explicitDisconnect = true)
        assertEquals(ConnectionOwner.NONE, coordinator.state.value.owner)
        assertNull(coordinator.tryAcquireBackground(sampleBinding))
        assertFalse(coordinator.canRunBackgroundReconnect(sampleBinding))

        // Non-explicit clearance (e.g. ViewModel onCleared) allows background takeover if configured.
        val fgGen2 = coordinator.acquireForeground(sampleBinding, "thread-2")
        assertNotEquals(fgGen, fgGen2)
        coordinator.releaseForeground(explicitDisconnect = false)
        assertNotNull(coordinator.tryAcquireBackground(sampleBinding))

        // Revoking credentials clears transports, cursors, and stops all reconnect loops.
        coordinator.revokeCredentials("unauthorized")
        assertTrue(coordinator.state.value.credentialsRevoked)
        assertEquals(0, coordinator.transportCount())
        assertEquals("", coordinator.state.value.lastCursor)
        assertNull(coordinator.tryAcquireBackground(sampleBinding))
        assertFalse(coordinator.canRunBackgroundReconnect(sampleBinding))

        // Route/binding change starts a fresh generation and allows connection again.
        val publicBinding = sampleBinding.copy(route = ConnectionRoute.PUBLIC)
        val newGen = coordinator.acquireForeground(publicBinding, "thread-3")
        assertFalse(coordinator.state.value.credentialsRevoked)
        assertTrue(newGen > fgGen2)
    }
}
