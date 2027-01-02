package com.shifamily.pocketagent

import android.content.SharedPreferences
import com.shifamily.pocketagent.core.DeviceFormFactor
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.LastUsedHostValidator
import com.shifamily.pocketagent.fastpath.SharedPreferencesFastPathPreferenceStore
import com.shifamily.pocketagent.fastpath.SharedPreferencesLastUsedHostStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies [SharedPreferencesFastPathPreferenceStore] distinguishes an unset key
 * (`!prefs.contains(PREF_KEY_ENABLED)` -> `null`) from an explicit `false` (`PA-454`).
 */
class FastPathPreferencesTest {

    private class FakeSharedPreferences : SharedPreferences {
        private val data = LinkedHashMap<String, Any?>()

        override fun getAll(): MutableMap<String, *> = LinkedHashMap(data)
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = LinkedHashMap<String, Any?>()
            private val removed = LinkedHashSet<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) removed.add(key) }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }

            override fun apply() {
                if (clearAll) data.clear()
                removed.forEach { data.remove(it) }
                pending.forEach { (k, v) -> data[k] = v }
            }
        }

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    }

    @Test
    fun distinguishesUnsetFromExplicitFalseAcrossTabletAndNonTabletRouters() {
        val prefs = FakeSharedPreferences()
        val store = SharedPreferencesFastPathPreferenceStore(prefs)

        // Fresh install: key absent -> loadEnabledOrNull() is null
        assertFalse(prefs.contains(FastPathRouter.PREF_KEY_ENABLED))
        assertNull(store.loadEnabledOrNull())

        // Unset tablet -> defaults ON (and Native PTY Terminal follows ON)
        val tabletRouter = FastPathRouter(
            preferenceStore = store,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.TABLET),
        )
        assertTrue(tabletRouter.currentState.isFastPathEnabled)
        assertTrue(tabletRouter.currentState.shouldShowNativeSurface)
        assertTrue(tabletRouter.currentState.shouldUseNativeTerminal)

        // Unset phone / foldable / other -> defaults OFF
        for (nonTablet in listOf(DeviceFormFactor.PHONE, DeviceFormFactor.FOLDABLE, DeviceFormFactor.OTHER)) {
            val router = FastPathRouter(
                preferenceStore = store,
                defaultEnabled = FastPathRouter.defaultFastPathEnabled(nonTablet),
            )
            assertFalse(router.currentState.isFastPathEnabled)
            assertFalse(router.currentState.shouldUseNativeTerminal)
        }

        // Tablet user turns Fast-Path explicitly OFF -> persisted key = false -> stays OFF on next launch
        tabletRouter.setFastPathEnabled(false)
        assertTrue(prefs.contains(FastPathRouter.PREF_KEY_ENABLED))
        assertEquals(false, store.loadEnabledOrNull())

        val restartedTablet = FastPathRouter(
            preferenceStore = store,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.TABLET),
        )
        assertFalse(restartedTablet.currentState.isFastPathEnabled)
        assertFalse(restartedTablet.currentState.shouldShowNativeSurface)
        assertFalse(restartedTablet.currentState.shouldUseNativeTerminal)

        // Phone user opts ON -> persisted key = true -> stays ON on next launch
        val phonePrefs = FakeSharedPreferences()
        val phoneStore = SharedPreferencesFastPathPreferenceStore(phonePrefs)
        val phoneRouter = FastPathRouter(
            preferenceStore = phoneStore,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.PHONE),
        )
        assertFalse(phoneRouter.currentState.isFastPathEnabled)
        phoneRouter.setFastPathEnabled(true)
        assertEquals(true, phoneStore.loadEnabledOrNull())
        val restartedPhone = FastPathRouter(
            preferenceStore = phoneStore,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.PHONE),
        )
        assertTrue(restartedPhone.currentState.isFastPathEnabled)
        assertTrue(restartedPhone.currentState.shouldUseNativeTerminal)
    }

    @Test
    fun sharedPreferencesLastUsedHostStorePersistsValidatesIsolatesAndClears() {
        val prefs = FakeSharedPreferences()
        val store = SharedPreferencesLastUsedHostStore(prefs, maxEntries = 3)

        assertNull(store.loadHostId("hub-a"))
        store.saveHostId("agent-02", "HUB-A")
        store.saveHostId("mbp", "hub-b")
        assertEquals("agent-02", store.loadHostId("hub-a"))
        assertEquals("mbp", store.loadHostId("HUB-B"))

        // Invalid host IDs are ignored.
        store.saveHostId("../escape", "hub-c")
        assertNull(store.loadHostId("hub-c"))

        // Re-instantiating over the same SharedPreferences simulates cold relaunch.
        val reloaded = SharedPreferencesLastUsedHostStore(prefs, maxEntries = 3)
        assertEquals("agent-02", reloaded.loadHostId("hub-a"))
        assertEquals("mbp", reloaded.loadHostId("hub-b"))

        // Clearing one server keeps the other intact; clearing the last removes the preference key.
        reloaded.clearHostId("hub-a")
        assertNull(reloaded.loadHostId("hub-a"))
        assertEquals("mbp", reloaded.loadHostId("hub-b"))
        reloaded.clearHostId("hub-b")
        assertFalse(prefs.contains(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1))

        // Corrupt JSON recovers gracefully.
        prefs.edit().putString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, "{corrupt").apply()
        assertNull(reloaded.loadHostId("hub-a"))
        reloaded.saveHostId("agent-02", "hub-a")
        assertEquals("agent-02", reloaded.loadHostId("hub-a"))

        // Clear all removes the key completely.
        reloaded.clearAll()
        assertFalse(prefs.contains(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1))
    }
}
