package com.shifamily.pocketagent.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import androidx.annotation.RequiresApi
import com.shifamily.pocketagent.core.NsdDiscoveredServer
import com.shifamily.pocketagent.core.NsdDiscoveryConstants
import com.shifamily.pocketagent.core.NsdDiscoveryParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.util.concurrent.Executors

enum class NsdBrowserStatus {
    IDLE,
    BROWSING,
    FAILED,
}

data class NsdBrowserUiState(
    val status: NsdBrowserStatus = NsdBrowserStatus.IDLE,
    val servers: List<NsdDiscoveredServer> = emptyList(),
    val errorMessage: String? = null,
)

/**
 * Bounded Android `NsdManager` browser for `_pocketagent._tcp` used strictly while
 * `ServerOnboardingScreen` is open (PA-377, mirrors iOS `BonjourBrowser.swift`).
 *
 * - Discovers `_pocketagent._tcp.` services on the LAN, parses `MDNS_TXT_KEYS` + URL
 *   normalization through [NsdDiscoveryParser], and exposes validated entries.
 * - Uses Android 14+ `NsdManager.registerServiceInfoCallback` on API 34+ and serialized
 *   `resolveService` on API 31–33 to avoid `FAILURE_ALREADY_ACTIVE`.
 * - Stops discovery and unregisters every resolver immediately on [stop] (screen dismissal).
 * - Never auto-connects without explicit user confirmation.
 */
class NsdBrowser(context: Context) {
    private val nsdManager =
        context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager

    private val lock = Any()
    private val callbackExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "PocketAgent-NsdBrowser").apply { isDaemon = true }
    }
    private var scope: CoroutineScope? = null

    private var isStarted: Boolean = false
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val resolvedByKey = LinkedHashMap<String, NsdDiscoveredServer>()

    // API 34+ active ServiceInfoCallback registrations keyed by service key.
    private val serviceInfoCallbacks = LinkedHashMap<String, NsdManager.ServiceInfoCallback>()
    private val resolverTimeouts = LinkedHashMap<String, Job>()

    // API 31–33 serialized resolve queue (NsdManager.resolveService rejects concurrent calls).
    private val legacyPendingQueue = ArrayDeque<NsdServiceInfo>()
    private var legacyResolvingKey: String? = null

    private val _uiState = MutableStateFlow(NsdBrowserUiState())
    val uiState: StateFlow<NsdBrowserUiState> = _uiState.asStateFlow()

    fun start() {
        val manager = nsdManager
        if (manager == null) {
            _uiState.value = NsdBrowserUiState(
                status = NsdBrowserStatus.FAILED,
                errorMessage = "Local network discovery is unavailable on this device.",
            )
            return
        }

        synchronized(lock) {
            if (isStarted) return
            isStarted = true
            resolvedByKey.clear()
            legacyPendingQueue.clear()
            legacyResolvingKey = null
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        }

        _uiState.value = NsdBrowserUiState(status = NsdBrowserStatus.BROWSING)

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {
                synchronized(lock) {
                    if (!isStarted || discoveryListener !== this) return
                }
                _uiState.value = _uiState.value.copy(
                    status = NsdBrowserStatus.BROWSING,
                    errorMessage = null,
                )
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!NsdDiscoveryParser.matchesServiceType(serviceInfo.serviceType)) return
                synchronized(lock) {
                    if (!isStarted || discoveryListener !== this) return
                    if (resolvedByKey.size >= NsdDiscoveryConstants.MAX_DISCOVERED_SERVERS &&
                        serviceKey(serviceInfo) !in resolvedByKey
                    ) {
                        return
                    }
                }
                enqueueResolution(manager, serviceInfo)
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                val key = serviceKey(serviceInfo)
                synchronized(lock) {
                    if (!isStarted || discoveryListener !== this) return
                    resolvedByKey.remove(key)
                    legacyPendingQueue.removeAll { serviceKey(it) == key }
                }
                unregisterServiceCallback(manager, key)
                publishSortedServers()
            }

            override fun onDiscoveryStopped(serviceType: String) {
                // State is updated by stop().
            }

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                synchronized(lock) {
                    if (discoveryListener !== this) return
                    discoveryListener = null
                    isStarted = false
                }
                _uiState.value = NsdBrowserUiState(
                    status = NsdBrowserStatus.FAILED,
                    servers = emptyList(),
                    errorMessage = "Could not search the local network for PocketAgent servers.",
                )
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                // Best-effort shutdown.
            }
        }

        synchronized(lock) {
            discoveryListener = listener
        }

        try {
            manager.discoverServices(
                NsdDiscoveryConstants.NSD_SERVICE_TYPE,
                NsdManager.PROTOCOL_DNS_SD,
                listener,
            )
        } catch (_: Exception) {
            synchronized(lock) {
                discoveryListener = null
                isStarted = false
            }
            _uiState.value = NsdBrowserUiState(
                status = NsdBrowserStatus.FAILED,
                servers = emptyList(),
                errorMessage = "Could not search the local network for PocketAgent servers.",
            )
        }
    }

    fun stop() {
        val manager = nsdManager
        val listenerToStop: NsdManager.DiscoveryListener?
        val callbacksToUnregister: List<NsdManager.ServiceInfoCallback>
        val timeoutsToCancel: List<Job>
        val scopeToCancel: CoroutineScope?

        synchronized(lock) {
            if (!isStarted && discoveryListener == null) {
                _uiState.value = NsdBrowserUiState(status = NsdBrowserStatus.IDLE)
                return
            }
            isStarted = false
            listenerToStop = discoveryListener
            discoveryListener = null
            callbacksToUnregister = serviceInfoCallbacks.values.toList()
            serviceInfoCallbacks.clear()
            timeoutsToCancel = resolverTimeouts.values.toList()
            resolverTimeouts.clear()
            legacyPendingQueue.clear()
            legacyResolvingKey = null
            resolvedByKey.clear()
            scopeToCancel = scope
            scope = null
        }

        timeoutsToCancel.forEach { it.cancel() }
        scopeToCancel?.cancel()

        if (manager != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                callbacksToUnregister.forEach { cb ->
                    try {
                        manager.unregisterServiceInfoCallback(cb)
                    } catch (_: Exception) {
                    }
                }
            }
            if (listenerToStop != null) {
                try {
                    manager.stopServiceDiscovery(listenerToStop)
                } catch (_: Exception) {
                }
            }
        }

        _uiState.value = NsdBrowserUiState(status = NsdBrowserStatus.IDLE, servers = emptyList())
    }

    private fun enqueueResolution(manager: NsdManager, serviceInfo: NsdServiceInfo) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            registerApi34ServiceInfoCallback(manager, serviceInfo)
        } else {
            enqueueLegacyResolve(manager, serviceInfo)
        }
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun registerApi34ServiceInfoCallback(manager: NsdManager, serviceInfo: NsdServiceInfo) {
        val key = serviceKey(serviceInfo)
        val currentScope: CoroutineScope?
        synchronized(lock) {
            if (!isStarted) return
            if (key in serviceInfoCallbacks) return
            currentScope = scope
        }

        val callback = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                synchronized(lock) {
                    if (serviceInfoCallbacks[key] === this) {
                        serviceInfoCallbacks.remove(key)
                        resolverTimeouts.remove(key)?.cancel()
                    }
                }
            }

            override fun onServiceUpdated(updatedInfo: NsdServiceInfo) {
                val active = synchronized(lock) { isStarted && serviceInfoCallbacks[key] === this }
                if (!active) return
                val hostCandidates = updatedInfo.hostAddresses.mapNotNull { it.hostAddress }
                val preferredHost = NsdDiscoveryParser.selectPreferredHostAddress(hostCandidates) ?: return
                val port = updatedInfo.port.takeIf { it in 1..65535 }
                val parsed = try {
                    NsdDiscoveryParser.makeServerFromBytes(
                        serviceName = updatedInfo.serviceName.orEmpty(),
                        host = preferredHost,
                        srvPort = port,
                        txtBytes = updatedInfo.attributes,
                    )
                } catch (_: Exception) {
                    return
                }
                synchronized(lock) {
                    if (!isStarted || serviceInfoCallbacks[key] !== this) return
                    resolvedByKey[key] = parsed
                    resolverTimeouts.remove(key)?.cancel()
                }
                publishSortedServers()
            }

            override fun onServiceLost() {
                synchronized(lock) {
                    if (serviceInfoCallbacks[key] === this) {
                        resolvedByKey.remove(key)
                    }
                }
                unregisterServiceCallback(manager, key)
                publishSortedServers()
            }

            override fun onServiceInfoCallbackUnregistered() {
                synchronized(lock) {
                    if (serviceInfoCallbacks[key] === this) {
                        serviceInfoCallbacks.remove(key)
                        resolverTimeouts.remove(key)?.cancel()
                    }
                }
            }
        }

        synchronized(lock) {
            if (!isStarted) return
            serviceInfoCallbacks[key] = callback
        }

        try {
            manager.registerServiceInfoCallback(serviceInfo, callbackExecutor, callback)
            val timeoutJob = currentScope?.launch {
                delay(RESOLVE_TIMEOUT_MS)
                val shouldUnregister = synchronized(lock) {
                    isStarted && serviceInfoCallbacks[key] === callback && key !in resolvedByKey
                }
                if (shouldUnregister) {
                    unregisterServiceCallback(manager, key)
                }
            }
            if (timeoutJob != null) {
                synchronized(lock) {
                    if (serviceInfoCallbacks[key] === callback) {
                        resolverTimeouts[key] = timeoutJob
                    } else {
                        timeoutJob.cancel()
                    }
                }
            }
        } catch (_: Exception) {
            synchronized(lock) {
                if (serviceInfoCallbacks[key] === callback) {
                    serviceInfoCallbacks.remove(key)
                }
            }
        }
    }

    private fun unregisterServiceCallback(manager: NsdManager, key: String) {
        val cb = synchronized(lock) {
            resolverTimeouts.remove(key)?.cancel()
            serviceInfoCallbacks.remove(key)
        } ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                manager.unregisterServiceInfoCallback(cb)
            } catch (_: Exception) {
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun enqueueLegacyResolve(manager: NsdManager, serviceInfo: NsdServiceInfo) {
        val key = serviceKey(serviceInfo)
        val shouldStartNext: Boolean
        synchronized(lock) {
            if (!isStarted) return
            if (legacyResolvingKey == key || legacyPendingQueue.any { serviceKey(it) == key }) return
            legacyPendingQueue.addLast(serviceInfo)
            shouldStartNext = legacyResolvingKey == null
        }
        if (shouldStartNext) {
            pumpLegacyResolveQueue(manager)
        }
    }

    @Suppress("DEPRECATION")
    private fun pumpLegacyResolveQueue(manager: NsdManager) {
        val nextInfo: NsdServiceInfo
        val key: String
        synchronized(lock) {
            if (!isStarted || legacyResolvingKey != null) return
            nextInfo = legacyPendingQueue.removeFirstOrNull() ?: return
            key = serviceKey(nextInfo)
            legacyResolvingKey = key
        }

        try {
            manager.resolveService(
                nextInfo,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                        synchronized(lock) {
                            if (legacyResolvingKey == key) legacyResolvingKey = null
                        }
                        pumpLegacyResolveQueue(manager)
                    }

                    override fun onServiceResolved(resolvedInfo: NsdServiceInfo) {
                        val hostAddress = resolvedInfo.host?.hostAddress
                        val preferredHost = hostAddress?.let {
                            NsdDiscoveryParser.selectPreferredHostAddress(listOf(it))
                        }
                        val port = resolvedInfo.port.takeIf { it in 1..65535 }
                        if (preferredHost != null) {
                            val parsed = try {
                                NsdDiscoveryParser.makeServerFromBytes(
                                    serviceName = resolvedInfo.serviceName.orEmpty(),
                                    host = preferredHost,
                                    srvPort = port,
                                    txtBytes = resolvedInfo.attributes,
                                )
                            } catch (_: Exception) {
                                null
                            }
                            if (parsed != null) {
                                synchronized(lock) {
                                    if (isStarted) {
                                        resolvedByKey[key] = parsed
                                    }
                                }
                                publishSortedServers()
                            }
                        }
                        synchronized(lock) {
                            if (legacyResolvingKey == key) legacyResolvingKey = null
                        }
                        pumpLegacyResolveQueue(manager)
                    }
                },
            )
        } catch (_: Exception) {
            synchronized(lock) {
                if (legacyResolvingKey == key) legacyResolvingKey = null
            }
            pumpLegacyResolveQueue(manager)
        }
    }

    private fun publishSortedServers() {
        val snapshot = synchronized(lock) {
            if (!isStarted) return
            NsdDiscoveryParser.dedupeAndSort(resolvedByKey.values)
        }
        _uiState.value = _uiState.value.copy(servers = snapshot)
    }

    private fun serviceKey(info: NsdServiceInfo): String {
        val name = info.serviceName.orEmpty().trim().lowercase()
        val type = info.serviceType.orEmpty().trim().trimEnd('.').lowercase()
        return "$name|$type"
    }

    companion object {
        private const val RESOLVE_TIMEOUT_MS: Long = 4_000L
    }
}
