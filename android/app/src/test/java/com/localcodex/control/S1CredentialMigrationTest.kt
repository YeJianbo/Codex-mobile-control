package com.localcodex.control

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemoryPrefs(
    initial: Map<String, Any?> = emptyMap(),
    var failCommit: Boolean = false,
) : SharedPreferences {
    private val map = LinkedHashMap<String, Any?>(initial)

    override fun getAll(): MutableMap<String, *> = LinkedHashMap(map)
    override fun getString(key: String?, defValue: String?): String? = (map[key] as? String) ?: defValue
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
    override fun getInt(key: String?, defValue: Int): Int = (map[key] as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = (map[key] as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = (map[key] as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = (map[key] as? Boolean) ?: defValue
    override fun contains(key: String?): Boolean = map.containsKey(key)
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private val removals = LinkedHashSet<String>()
        private var clear = false

        override fun putString(key: String?, value: String?) = apply { if (key != null) { removals.remove(key); pending[key] = value } }
        override fun putStringSet(key: String?, values: MutableSet<String>?) = apply {}
        override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
        override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
        override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
        override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
        override fun remove(key: String?) = apply { if (key != null) removals.add(key) }
        override fun clear() = apply { clear = true }
        override fun commit(): Boolean {
            if (failCommit) return false
            if (clear) map.clear()
            for (k in removals) map.remove(k)
            for ((k, v) in pending) {
                if (v == null) map.remove(k) else map[k] = v
            }
            return true
        }
        override fun apply() {
            commit()
        }
    }
}

class S1CredentialMigrationTest {
    @Test
    fun healthyEncryptedStoreMigratesLegacySecretAndRemovesPlaintextOnlyAfterVerifiedCommit() {
        val plaintext = InMemoryPrefs(mapOf("token" to "legacy-device-tok", "remotePassword" to "legacy-pw"))
        val encrypted = InMemoryPrefs()
        val store = ConnectionStore(plaintext, encrypted)

        assertEquals("legacy-device-tok", store.token())
        assertEquals(CredentialStorageStatus.MIGRATED, store.storageStatus())
        assertEquals("legacy-device-tok", encrypted.getString("token", null))
        assertFalse(plaintext.contains("token"))

        assertEquals("legacy-pw", store.remotePassword())
        assertEquals("legacy-pw", encrypted.getString("remotePassword", null))
        assertFalse(plaintext.contains("remotePassword"))
        assertFalse(store.hasLegacyPlaintextSecret())
    }

    @Test
    fun failedEncryptedCommitRetainsLegacySecretAndEntersTemporaryInMemoryStatus() {
        val plaintext = InMemoryPrefs(mapOf("token" to "old-working-token"))
        val brokenEncrypted = InMemoryPrefs(failCommit = true)
        val store = ConnectionStore(plaintext, brokenEncrypted)

        assertEquals("old-working-token", store.token())
        assertEquals(CredentialStorageStatus.TEMPORARY_IN_MEMORY, store.storageStatus())
        assertTrue("must not remove legacy secret when encrypted commit failed", plaintext.contains("token"))
        assertNull(brokenEncrypted.getString("token", null))
    }

    @Test
    fun keystoreUnavailableNeverWritesNewSecretsToPlaintextPrefs() {
        val plaintext = InMemoryPrefs()
        val store = ConnectionStore(plaintext, null, "KeyStoreException")

        assertEquals(CredentialStorageStatus.KEYSTORE_UNAVAILABLE, store.storageStatus())
        store.saveProfile("https://127.0.0.1:38457", "fresh-secret-token", "", "pw-secret", "", ConnectionRoute.AUTO)

        assertFalse("new token must never be persisted to plaintext prefs", plaintext.contains("token"))
        assertFalse("new remotePassword must never be persisted to plaintext prefs", plaintext.contains("remotePassword"))
        assertEquals("fresh-secret-token", store.token())
        assertEquals("pw-secret", store.remotePassword())
        assertEquals(CredentialStorageStatus.TEMPORARY_IN_MEMORY, store.storageStatus())

        store.clearCredentials()
        assertEquals("", store.token())
        assertEquals("", store.remotePassword())
    }

    @Test
    fun gatewayClientUsesBearerHeaderOnNewGatewayAndFallsBackOnlyForLegacyGateway() {
        val client = GatewayClient("https://gw.example.com/prefix", "dev-token-123", remotePassword = "rp", useDeviceCertificate = false)
        val reqNew = client.buildEventWebSocketRequest(deferActivities = true, streamThreadId = "t-1")
        assertEquals("Bearer dev-token-123", reqNew.header("Authorization"))
        assertFalse("token must not appear in WS URL", reqNew.url.toString().contains("dev-token-123"))
        assertTrue(reqNew.url.toString().contains("/prefix/ws?device=Android"))

        client.supportsBearerWs = false
        val reqLegacy = client.buildEventWebSocketRequest(deferActivities = false, streamThreadId = null)
        assertNull(reqLegacy.header("Authorization"))
        assertTrue(reqLegacy.url.toString().contains("token=dev-token-123"))
    }
}
