package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * High-level OS network interface category reported to the web client on
 * `pocketagent:network-change` (PA-377, mirrors iOS PA-350).
 */
@Serializable
enum class NetworkInterfaceType(val wireValue: String) {
    @SerialName("wifi")
    WIFI("wifi"),

    @SerialName("cellular")
    CELLULAR("cellular"),

    @SerialName("wired")
    WIRED("wired"),

    @SerialName("vpn")
    VPN("vpn"),

    @SerialName("other")
    OTHER("other"),

    @SerialName("none")
    NONE("none"),
}

/**
 * Raw snapshot extracted from Android `ConnectivityManager` (`NetworkCapabilities` +
 * `LinkProperties`) so transition and debounce classification can be unit-tested in
 * pure-JVM `:core`.
 */
data class RawNetworkPathSnapshot(
    val isSatisfied: Boolean,
    val usesWiFi: Boolean = false,
    val usesCellular: Boolean = false,
    val usesWiredEthernet: Boolean = false,
    val usesVpn: Boolean = false,
    val usesOther: Boolean = false,
    val interfaceNames: List<String> = emptyList(),
    val networkHandle: Long? = null,
)

/** Payload dispatched on `window` as `CustomEvent('pocketagent:network-change')`. */
@Serializable
data class NetworkChangeEventPayload(
    val online: Boolean,
    val interfaceType: NetworkInterfaceType,
    val generation: Int,
) {
    fun toSafeJavaScriptJson(): String = payloadJson.encodeToString(this)

    companion object {
        private val payloadJson = Json { encodeDefaults = true }
    }
}

/** Classified result of committing a debounced network path snapshot. */
sealed class NetworkPathTransition {
    /** First baseline snapshot observed when monitoring starts (no web event emitted). */
    data class Initial(val eventPayload: NetworkChangeEventPayload) : NetworkPathTransition()

    /** Settled snapshot matches the previously committed route (no web event emitted). */
    data object Unchanged : NetworkPathTransition()

    /** Active path dropped offline (no reconnect event emitted; callers pause keep-awake). */
    data class WentOffline(val eventPayload: NetworkChangeEventPayload) : NetworkPathTransition()

    /** Path recovered from offline to online (bumps `generation`; dispatch reconnect event). */
    data class Recovered(val eventPayload: NetworkChangeEventPayload) : NetworkPathTransition()

    /** Active satisfied path switched interface or underlying route (e.g. Wi-Fi <-> Cellular <-> VPN). */
    data class InterfaceSwitched(val eventPayload: NetworkChangeEventPayload) : NetworkPathTransition()

    /**
     * Returns `true` only when the web client should immediately reset reconnect backoff
     * and probe/re-establish stale WebSocket and SSE streams.
     */
    val shouldDispatchWebEvent: Boolean
        get() = when (this) {
            is Recovered, is InterfaceSwitched -> true
            is Initial, Unchanged, is WentOffline -> false
        }

    val payload: NetworkChangeEventPayload?
        get() = when (this) {
            is Initial -> eventPayload
            is WentOffline -> eventPayload
            is Recovered -> eventPayload
            is InterfaceSwitched -> eventPayload
            Unchanged -> null
        }
}

/** Classifies raw OS network traits into a canonical [NetworkInterfaceType]. */
object NetworkPathClassifier {
    private val vpnPrefixes = listOf("utun", "ipsec", "ppp", "tun", "wg", "tailscale")

    fun isVpnInterfaceName(name: String): Boolean {
        val lower = name.trim().lowercase()
        if (lower.isEmpty()) return false
        return vpnPrefixes.any { lower.startsWith(it) }
    }

    fun classify(snapshot: RawNetworkPathSnapshot): NetworkInterfaceType {
        if (!snapshot.isSatisfied) return NetworkInterfaceType.NONE
        if (snapshot.usesVpn || snapshot.interfaceNames.any(::isVpnInterfaceName)) {
            return NetworkInterfaceType.VPN
        }
        if (snapshot.usesWiFi) return NetworkInterfaceType.WIFI
        if (snapshot.usesCellular) return NetworkInterfaceType.CELLULAR
        if (snapshot.usesWiredEthernet) return NetworkInterfaceType.WIRED
        if (snapshot.usesOther) return NetworkInterfaceType.OTHER
        return NetworkInterfaceType.OTHER
    }
}

/**
 * Pure-JVM debounced transition classifier for `ConnectivityManager.NetworkCallback` updates.
 *
 * Tracks the full underlying route signature (transport flags, normalized interface names,
 * and optional Android `Network.networkHandle`) in addition to the public [NetworkInterfaceType],
 * so a Wi-Fi <-> Cellular handoff *underneath* an active Tailscale/VPN tunnel still bumps
 * `generation` and triggers instant socket probing.
 */
class NetworkPathTransitionTracker(
    debounceMs: Long = DEFAULT_DEBOUNCE_MS,
) {
    private data class RouteSignature(
        val isSatisfied: Boolean,
        val interfaceType: NetworkInterfaceType,
        val usesWiFi: Boolean,
        val usesCellular: Boolean,
        val usesWiredEthernet: Boolean,
        val usesVpn: Boolean,
        val usesOther: Boolean,
        val normalizedInterfaceNames: List<String>,
        val networkHandle: Long?,
    ) {
        companion object {
            fun from(snapshot: RawNetworkPathSnapshot): RouteSignature = RouteSignature(
                isSatisfied = snapshot.isSatisfied,
                interfaceType = NetworkPathClassifier.classify(snapshot),
                usesWiFi = snapshot.usesWiFi,
                usesCellular = snapshot.usesCellular,
                usesWiredEthernet = snapshot.usesWiredEthernet,
                usesVpn = snapshot.usesVpn,
                usesOther = snapshot.usesOther,
                normalizedInterfaceNames = snapshot.interfaceNames
                    .map { it.trim().lowercase() }
                    .filter { it.isNotEmpty() }
                    .distinct()
                    .sorted(),
                networkHandle = snapshot.networkHandle,
            )
        }
    }

    val debounceMs: Long = debounceMs.coerceAtLeast(0L)

    var generation: Int = 0
        private set

    var isOnline: Boolean = true
        private set

    var currentInterfaceType: NetworkInterfaceType = NetworkInterfaceType.OTHER
        private set

    private var committed: RouteSignature? = null
    private var pendingSnapshot: RawNetworkPathSnapshot? = null
    private var pendingDeadlineMs: Long? = null
    private var sawUnsatisfiedDuringWindow: Boolean = false

    val nextFlushDeadlineMs: Long?
        get() = pendingDeadlineMs

    /**
     * Records a raw path update at monotonic timestamp [atMs].
     *
     * The very first update establishes the initial baseline immediately without firing
     * a reconnect event; subsequent updates are debounced for [debounceMs] and committed
     * via [flushIfDue].
     */
    fun recordRawUpdate(
        snapshot: RawNetworkPathSnapshot,
        atMs: Long,
    ): NetworkPathTransition? {
        if (committed == null) {
            return applySettled(snapshot, sawUnsatisfiedDuringDebounce = false)
        }
        if (!snapshot.isSatisfied) {
            sawUnsatisfiedDuringWindow = true
        }
        pendingSnapshot = snapshot
        pendingDeadlineMs = atMs + debounceMs
        if (debounceMs == 0L) {
            return flushIfDue(atMs)
        }
        return null
    }

    /** Commits the pending debounced update once `atMs >= nextFlushDeadlineMs`. */
    fun flushIfDue(atMs: Long): NetworkPathTransition? {
        val pending = pendingSnapshot ?: return null
        val deadline = pendingDeadlineMs ?: return null
        if (atMs < deadline) return null

        val sawDrop = sawUnsatisfiedDuringWindow
        pendingSnapshot = null
        pendingDeadlineMs = null
        sawUnsatisfiedDuringWindow = false
        return applySettled(pending, sawUnsatisfiedDuringDebounce = sawDrop)
    }

    /**
     * Applies an already-debounced snapshot directly (used by `ConnectivityObserver`
     * after its coroutine debounce timer settles).
     */
    fun applySettled(
        snapshot: RawNetworkPathSnapshot,
        sawUnsatisfiedDuringDebounce: Boolean = false,
    ): NetworkPathTransition {
        val next = RouteSignature.from(snapshot)
        val previous = committed

        if (previous == null) {
            committed = next
            isOnline = next.isSatisfied
            currentInterfaceType = next.interfaceType
            return NetworkPathTransition.Initial(
                NetworkChangeEventPayload(
                    online = next.isSatisfied,
                    interfaceType = next.interfaceType,
                    generation = generation,
                ),
            )
        }

        if (!next.isSatisfied) {
            committed = next
            isOnline = false
            currentInterfaceType = NetworkInterfaceType.NONE
            return if (previous.isSatisfied) {
                NetworkPathTransition.WentOffline(
                    NetworkChangeEventPayload(
                        online = false,
                        interfaceType = NetworkInterfaceType.NONE,
                        generation = generation,
                    ),
                )
            } else {
                NetworkPathTransition.Unchanged
            }
        }

        // Next path is satisfied.
        committed = next
        isOnline = true
        currentInterfaceType = next.interfaceType

        if (!previous.isSatisfied) {
            generation += 1
            return NetworkPathTransition.Recovered(
                NetworkChangeEventPayload(
                    online = true,
                    interfaceType = next.interfaceType,
                    generation = generation,
                ),
            )
        }

        if (next != previous) {
            generation += 1
            return NetworkPathTransition.InterfaceSwitched(
                NetworkChangeEventPayload(
                    online = true,
                    interfaceType = next.interfaceType,
                    generation = generation,
                ),
            )
        }

        if (sawUnsatisfiedDuringDebounce) {
            generation += 1
            return NetworkPathTransition.Recovered(
                NetworkChangeEventPayload(
                    online = true,
                    interfaceType = next.interfaceType,
                    generation = generation,
                ),
            )
        }

        return NetworkPathTransition.Unchanged
    }

    companion object {
        const val DEFAULT_DEBOUNCE_MS: Long = 250L
    }
}
