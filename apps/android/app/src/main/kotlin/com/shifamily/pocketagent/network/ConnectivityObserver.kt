package com.shifamily.pocketagent.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import com.shifamily.pocketagent.core.NetworkChangeEventPayload
import com.shifamily.pocketagent.core.NetworkInterfaceType
import com.shifamily.pocketagent.core.NetworkPathTransition
import com.shifamily.pocketagent.core.NetworkPathTransitionTracker
import com.shifamily.pocketagent.core.RawNetworkPathSnapshot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class ConnectivityUiState(
    val isOnline: Boolean = true,
    val interfaceType: NetworkInterfaceType = NetworkInterfaceType.OTHER,
    val generation: Int = 0,
    val latestEvent: NetworkChangeEventPayload? = null,
)

/**
 * Observes Android OS network reachability and interface transitions (online/offline,
 * Wi-Fi <-> Cellular <-> Wired <-> VPN/Tailscale) via `ConnectivityManager.NetworkCallback`
 * with 250 ms debouncing backed by [NetworkPathTransitionTracker] (PA-377).
 *
 * Emits [networkChangeEvents] strictly on recovery or interface switches so open WebView
 * windows can dispatch `OriginGuard`-checked `pocketagent:network-change` (deferred while
 * locked) and immediately reset WebSocket/SSE backoff.
 */
class ConnectivityObserver(
    context: Context,
    private val scope: CoroutineScope,
    private val debounceMs: Long = NetworkPathTransitionTracker.DEFAULT_DEBOUNCE_MS,
    private val onOnlineStateChanged: (Boolean) -> Unit = {},
) {
    private val connectivityManager =
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val tracker = NetworkPathTransitionTracker(debounceMs = debounceMs)
    private val callbackLock = Any()

    private var isStarted: Boolean = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var activeDefaultNetwork: Network? = null
    private var activeCapabilities: NetworkCapabilities? = null
    private var activeLinkProperties: LinkProperties? = null

    private var debounceJob: Job? = null
    private var hasSeededBaseline: Boolean = false
    private var sawUnsatisfiedDuringDebounce: Boolean = false

    private val _uiState = MutableStateFlow(ConnectivityUiState())
    val uiState: StateFlow<ConnectivityUiState> = _uiState.asStateFlow()

    private val _networkChangeEvents = MutableSharedFlow<NetworkChangeEventPayload>(
        replay = 0,
        extraBufferCapacity = 8,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    val networkChangeEvents: SharedFlow<NetworkChangeEventPayload> = _networkChangeEvents.asSharedFlow()

    fun start() {
        val cm = connectivityManager ?: return
        synchronized(callbackLock) {
            if (isStarted) return
            isStarted = true
        }

        // Seed initial baseline immediately without waiting for debounce or emitting a spurious
        // reconnect event on launch.
        val initialSnapshot = readCurrentDefaultSnapshot(cm)
        scope.launch {
            handleRawSnapshot(initialSnapshot)
        }

        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val snapshot = synchronized(callbackLock) {
                    activeDefaultNetwork = network
                    activeCapabilities = safeGetCapabilities(cm, network)
                    activeLinkProperties = safeGetLinkProperties(cm, network)
                    buildSnapshot(network, activeCapabilities, activeLinkProperties)
                }
                scope.launch { handleRawSnapshot(snapshot) }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val snapshot = synchronized(callbackLock) {
                    if (activeDefaultNetwork != null && activeDefaultNetwork != network) {
                        // A new default network took over before onAvailable ran.
                        activeDefaultNetwork = network
                        activeLinkProperties = safeGetLinkProperties(cm, network)
                    } else if (activeDefaultNetwork == null) {
                        activeDefaultNetwork = network
                        activeLinkProperties = safeGetLinkProperties(cm, network)
                    }
                    activeCapabilities = networkCapabilities
                    buildSnapshot(network, activeCapabilities, activeLinkProperties)
                }
                scope.launch { handleRawSnapshot(snapshot) }
            }

            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                val snapshot = synchronized(callbackLock) {
                    if (activeDefaultNetwork != null && activeDefaultNetwork != network) {
                        return
                    }
                    activeDefaultNetwork = network
                    activeLinkProperties = linkProperties
                    val caps = activeCapabilities ?: safeGetCapabilities(cm, network)
                    activeCapabilities = caps
                    buildSnapshot(network, caps, linkProperties)
                }
                scope.launch { handleRawSnapshot(snapshot) }
            }

            override fun onLost(network: Network) {
                val snapshot = synchronized(callbackLock) {
                    if (activeDefaultNetwork != null && activeDefaultNetwork != network) {
                        return
                    }
                    activeDefaultNetwork = null
                    activeCapabilities = null
                    activeLinkProperties = null
                    RawNetworkPathSnapshot(isSatisfied = false)
                }
                scope.launch { handleRawSnapshot(snapshot) }
            }

            override fun onUnavailable() {
                val snapshot = synchronized(callbackLock) {
                    activeDefaultNetwork = null
                    activeCapabilities = null
                    activeLinkProperties = null
                    RawNetworkPathSnapshot(isSatisfied = false)
                }
                scope.launch { handleRawSnapshot(snapshot) }
            }
        }

        try {
            cm.registerDefaultNetworkCallback(callback)
            synchronized(callbackLock) {
                networkCallback = callback
            }
        } catch (_: Exception) {
            synchronized(callbackLock) {
                isStarted = false
                networkCallback = null
            }
        }
    }

    fun stop() {
        val cm = connectivityManager
        val callbackToRemove = synchronized(callbackLock) {
            if (!isStarted) return
            isStarted = false
            activeDefaultNetwork = null
            activeCapabilities = null
            activeLinkProperties = null
            val cb = networkCallback
            networkCallback = null
            cb
        }
        if (cm != null && callbackToRemove != null) {
            try {
                cm.unregisterNetworkCallback(callbackToRemove)
            } catch (_: Exception) {
                // Ignore if already unregistered.
            }
        }
        scope.launch {
            debounceJob?.cancel()
            debounceJob = null
            sawUnsatisfiedDuringDebounce = false
        }
    }

    private fun handleRawSnapshot(snapshot: RawNetworkPathSnapshot) {
        if (!hasSeededBaseline && debounceJob == null) {
            hasSeededBaseline = true
            val initial = tracker.applySettled(snapshot, sawUnsatisfiedDuringDebounce = false)
            if (initial is NetworkPathTransition.Initial) {
                val payload = initial.eventPayload
                _uiState.value = ConnectivityUiState(
                    isOnline = payload.online,
                    interfaceType = payload.interfaceType,
                    generation = payload.generation,
                    latestEvent = payload,
                )
                onOnlineStateChanged(payload.online)
                return
            }
        }

        if (!snapshot.isSatisfied) {
            sawUnsatisfiedDuringDebounce = true
        }
        debounceJob?.cancel()
        val delayMs = debounceMs.coerceAtLeast(0L)
        debounceJob = scope.launch {
            if (delayMs > 0L) {
                delay(delayMs)
            }
            val sawDrop = sawUnsatisfiedDuringDebounce
            sawUnsatisfiedDuringDebounce = false
            debounceJob = null
            commitSettledSnapshot(snapshot, sawUnsatisfiedDuringDebounce = sawDrop)
        }
    }

    private fun commitSettledSnapshot(
        snapshot: RawNetworkPathSnapshot,
        sawUnsatisfiedDuringDebounce: Boolean,
    ) {
        val transition = tracker.applySettled(
            snapshot = snapshot,
            sawUnsatisfiedDuringDebounce = sawUnsatisfiedDuringDebounce,
        )
        val payload = transition.payload
        _uiState.value = ConnectivityUiState(
            isOnline = tracker.isOnline,
            interfaceType = tracker.currentInterfaceType,
            generation = tracker.generation,
            latestEvent = payload ?: _uiState.value.latestEvent,
        )
        onOnlineStateChanged(tracker.isOnline)
        if (transition.shouldDispatchWebEvent && payload != null) {
            _networkChangeEvents.tryEmit(payload)
        }
    }

    private fun readCurrentDefaultSnapshot(cm: ConnectivityManager): RawNetworkPathSnapshot {
        val network = try {
            cm.activeNetwork
        } catch (_: Exception) {
            null
        } ?: return RawNetworkPathSnapshot(isSatisfied = false)

        val caps = safeGetCapabilities(cm, network)
        val linkProps = safeGetLinkProperties(cm, network)
        synchronized(callbackLock) {
            activeDefaultNetwork = network
            activeCapabilities = caps
            activeLinkProperties = linkProps
        }
        return buildSnapshot(network, caps, linkProps)
    }

    private fun safeGetCapabilities(cm: ConnectivityManager, network: Network): NetworkCapabilities? =
        try {
            cm.getNetworkCapabilities(network)
        } catch (_: Exception) {
            null
        }

    private fun safeGetLinkProperties(cm: ConnectivityManager, network: Network): LinkProperties? =
        try {
            cm.getLinkProperties(network)
        } catch (_: Exception) {
            null
        }

    private fun buildSnapshot(
        network: Network,
        caps: NetworkCapabilities?,
        linkProps: LinkProperties?,
    ): RawNetworkPathSnapshot {
        if (caps == null) {
            return RawNetworkPathSnapshot(isSatisfied = false)
        }
        val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        if (!hasInternet) {
            return RawNetworkPathSnapshot(isSatisfied = false)
        }

        val usesWiFi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        val usesCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
        val usesEthernet = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        val usesVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        val usesOther = !usesWiFi && !usesCellular && !usesEthernet && !usesVpn

        val names = buildList {
            linkProps?.interfaceName?.takeIf { it.isNotBlank() }?.let { add(it) }
            linkProps?.routes?.forEach { route ->
                route.`interface`?.takeIf { it.isNotBlank() }?.let { add(it) }
            }
        }

        return RawNetworkPathSnapshot(
            isSatisfied = true,
            usesWiFi = usesWiFi,
            usesCellular = usesCellular,
            usesWiredEthernet = usesEthernet,
            usesVpn = usesVpn,
            usesOther = usesOther,
            interfaceNames = names,
            networkHandle = network.networkHandle,
        )
    }
}
