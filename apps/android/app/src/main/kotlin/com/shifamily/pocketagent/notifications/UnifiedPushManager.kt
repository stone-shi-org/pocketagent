package com.shifamily.pocketagent.notifications

import android.content.Context
import android.content.pm.PackageManager
import org.unifiedpush.android.connector.UnifiedPush

/**
 * Abstraction over `org.unifiedpush.android.connector.UnifiedPush` so unit and instrumented
 * tests can verify distributor discovery, registration, and unregistration deterministically.
 */
interface UnifiedPushBridge {
    fun getDistributors(context: Context): List<String>
    fun getSavedDistributor(context: Context): String?
    fun saveDistributor(context: Context, distributorPackage: String)
    fun register(context: Context, instance: String)
    fun unregister(context: Context, instance: String)
    fun removeDistributor(context: Context)
}

object DefaultUnifiedPushBridge : UnifiedPushBridge {
    override fun getDistributors(context: Context): List<String> = try {
        UnifiedPush.getDistributors(context)
    } catch (_: Exception) {
        emptyList()
    }

    override fun getSavedDistributor(context: Context): String? = try {
        UnifiedPush.getSavedDistributor(context)
    } catch (_: Exception) {
        null
    }

    override fun saveDistributor(context: Context, distributorPackage: String) {
        UnifiedPush.saveDistributor(context, distributorPackage)
    }

    override fun register(context: Context, instance: String) {
        UnifiedPush.register(context, instance = instance)
    }

    override fun unregister(context: Context, instance: String) {
        UnifiedPush.unregister(context, instance = instance)
    }

    override fun removeDistributor(context: Context) {
        try {
            UnifiedPush.removeDistributor(context)
        } catch (_: Exception) {
        }
    }
}

/**
 * Manages UnifiedPush distributor discovery and registration on Android (PA-371).
 *
 * Works with any standard UnifiedPush distributor installed on the device (e.g. `ntfy`,
 * `NextPush`, `Sunup`) with zero Google Play Services or Firebase credentials required.
 */
class UnifiedPushManager(
    private val context: Context,
    private val bridge: UnifiedPushBridge = DefaultUnifiedPushBridge,
) {
    fun availableDistributors(): List<Pair<String, String>> {
        val pm = context.packageManager
        return bridge.getDistributors(context).map { pkg ->
            val label = try {
                val info = pm.getApplicationInfo(pkg, 0)
                pm.getApplicationLabel(info).toString().ifBlank { pkg }
            } catch (_: PackageManager.NameNotFoundException) {
                pkg
            } catch (_: Exception) {
                pkg
            }
            pkg to label
        }
    }

    fun savedDistributor(): String? = bridge.getSavedDistributor(context)

    /**
     * Selects [preferredPackage] (or the saved / first installed distributor) and requests
     * a UnifiedPush endpoint. Returns the chosen distributor package name, or `null` if no
     * distributor is installed on the device.
     */
    fun register(preferredPackage: String? = null): String? {
        val distributors = bridge.getDistributors(context)
        val chosen = when {
            !preferredPackage.isNullOrBlank() && preferredPackage in distributors -> preferredPackage
            else -> bridge.getSavedDistributor(context)?.takeIf { it in distributors }
                ?: distributors.firstOrNull()
        } ?: return null

        bridge.saveDistributor(context, chosen)
        bridge.register(context, DEFAULT_INSTANCE)
        return chosen
    }

    fun unregister() {
        try {
            bridge.unregister(context, DEFAULT_INSTANCE)
        } catch (_: Exception) {
        }
        bridge.removeDistributor(context)
    }

    companion object {
        const val DEFAULT_INSTANCE = "pocketagent_default"
    }
}
