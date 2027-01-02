package com.shifamily.pocketagent.diagnostics

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.webkit.WebSettings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.webkit.WebViewCompat
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppBuildVersionFormatter
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AssetCacheConfig
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiagnosticsCacheSnapshot
import com.shifamily.pocketagent.core.DiagnosticsCapabilitiesSnapshot
import com.shifamily.pocketagent.core.DiagnosticsConnectivitySnapshot
import com.shifamily.pocketagent.core.DiagnosticsDeviceSnapshot
import com.shifamily.pocketagent.core.DiagnosticsHealthStatus
import com.shifamily.pocketagent.core.DiagnosticsNetworkState
import com.shifamily.pocketagent.core.DiagnosticsNotificationAuthStatus
import com.shifamily.pocketagent.core.DiagnosticsPushSnapshot
import com.shifamily.pocketagent.core.DiagnosticsSanitizer
import com.shifamily.pocketagent.core.DiagnosticsSnapshot
import com.shifamily.pocketagent.core.DisplayEnvironmentKind
import com.shifamily.pocketagent.core.ExternalDisplayScalingMetrics
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HealthProbeResult
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.notifications.LiveUpdateNotificationManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.offline.OfflineNotesCoordinator
import com.shifamily.pocketagent.scanner.DocumentScannerLauncher
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * On-device Diagnostics & Network Inspector sheet (`PA-386`, mirrors iOS `PA-359` `DiagnosticsView`).
 *
 * Security & privacy invariants:
 * - Strictly denied and dismissed while App Lock is active (`AppLockPolicy.allowsDiagnosticsPresentation`).
 * - Displays and copies ONLY scrubbed, zero-secret operational health metrics: active server origin
 *   (never query/token/path), Chromium WebView version, Android API level & foldable posture,
 *   push transport state & 8-hex scrubbed token prefix, network interface & reconnect count,
 *   OkHttp + WebView disk cache sizes, scoped offline queue counts, and native capability flags.
 * - One-tap **Copy Redacted Summary** is guaranteed free of cookies, keys, bearer prefixes,
 *   filesystem/URL paths, prompts, terminal logs, or note content.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DiagnosticsScreen(
    serverStore: ServerStore,
    connectivityObserver: ConnectivityObserver,
    webCacheManager: WebCacheManager,
    captureQueueCoordinator: CaptureQueueCoordinator,
    offlineNotesCoordinator: OfflineNotesCoordinator,
    localNotificationManager: LocalNotificationManager,
    liveUpdateNotificationManager: LiveUpdateNotificationManager,
    nativePushCoordinator: NativePushCoordinator,
    healthTracker: DiagnosticsHealthTracker,
    layoutProfile: DeviceLayoutProfile,
    externalDisplayMetrics: ExternalDisplayScalingMetrics,
    supportsNativeInk: Boolean,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    healthProbeClient: HealthProbeClient = remember { HealthProbeClient(OkHttpSameOriginTransport()) },
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()

    val isAllowed = AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)
    val storeSnapshot by serverStore.state.collectAsState()
    val activeProfile: ServerProfile? = storeSnapshot.activeProfile
    val connectivityUi by connectivityObserver.uiState.collectAsState()
    val cacheHits by webCacheManager.cacheHitCount.collectAsState()
    val prefetchStatus by webCacheManager.lastPrefetchStatus.collectAsState()
    val captureCountsState by captureQueueCoordinator.queueCounts.collectAsState()
    val isFlushingCaptures by captureQueueCoordinator.isFlushing.collectAsState()
    val offlineNotesState by offlineNotesCoordinator.uiState.collectAsState()
    val liveConnectionState by nativePushCoordinator.liveConnectionState.collectAsState()
    val healthRecords by healthTracker.recordsByProfileId.collectAsState()

    var okHttpCacheBytes by remember { mutableLongStateOf(0L) }
    var webViewCacheBytes by remember { mutableLongStateOf(0L) }
    var webViewVersion by remember { mutableStateOf<String?>(null) }
    var webViewPackage by remember { mutableStateOf<String?>(null) }
    var activeLiveUpdateCount by remember { mutableStateOf(0) }
    var canPostPromotedLiveUpdates by remember { mutableStateOf(false) }
    var notificationAuth by remember { mutableStateOf(DiagnosticsNotificationAuthStatus.UNKNOWN) }
    var isProbingHealth by remember { mutableStateOf(false) }
    var copiedSummary by remember { mutableStateOf(false) }
    var confirmingDiscardCaptures by remember { mutableStateOf(false) }
    var probeJob by remember { mutableStateOf<Job?>(null) }

    fun refreshAll(runHealthProbe: Boolean) {
        if (!AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)) return
        captureQueueCoordinator.refreshCounts()
        offlineNotesCoordinator.refreshForProfile(activeProfile, isLocked = isLocked)
        activeLiveUpdateCount = liveUpdateNotificationManager.activeCount()
        canPostPromotedLiveUpdates = liveUpdateNotificationManager.canPostPromotedNotifications()
        notificationAuth = resolveNotificationAuthStatus(localNotificationManager)

        coroutineScope.launch {
            val (okBytes, wvBytes, wvInfo) = withContext(Dispatchers.IO) {
                Triple(
                    webCacheManager.diskCacheSizeBytes(),
                    webCacheManager.webViewCacheSizeBytes(),
                    resolveChromiumWebViewInfo(context),
                )
            }
            if (!AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)) return@launch
            okHttpCacheBytes = okBytes
            webViewCacheBytes = wvBytes
            webViewVersion = wvInfo.first
            webViewPackage = wvInfo.second
        }

        if (!runHealthProbe) return
        val targetProfile = activeProfile ?: return
        probeJob?.cancel()
        isProbingHealth = true
        probeJob = coroutineScope.launch {
            val result = withContext(Dispatchers.IO) {
                healthProbeClient.probe(targetProfile.urlString)
            }
            isProbingHealth = false
            if (!AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)) return@launch
            when (result) {
                is HealthProbeResult.Success -> {
                    healthTracker.recordSuccess(result.value, profileId = targetProfile.id)
                    serverStore.updateProbeMetadata(
                        id = targetProfile.id,
                        kind = result.value.kind,
                        version = result.value.version,
                    )
                }

                is HealthProbeResult.Failure -> {
                    healthTracker.recordFailure(
                        failure = result.error,
                        profileId = targetProfile.id,
                        fallbackKind = targetProfile.kind,
                        fallbackVersion = targetProfile.lastVersion,
                    )
                }
            }
        }
    }

    LaunchedEffect(isLocked) {
        if (!isAllowed) {
            probeJob?.cancel()
            probeJob = null
            confirmingDiscardCaptures = false
            onDismiss()
        }
    }

    LaunchedEffect(activeProfile?.id, isAllowed) {
        if (isAllowed) {
            refreshAll(runHealthProbe = true)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            probeJob?.cancel()
            probeJob = null
        }
    }

    if (!isAllowed) {
        return
    }

    BackHandler(enabled = true) {
        onDismiss()
    }

    val healthRecord = activeProfile?.id?.let { healthRecords[it] }
    val effectiveServerKind = when {
        healthRecord != null && healthRecord.serverKind != ServerKind.UNKNOWN -> healthRecord.serverKind
        activeProfile != null -> activeProfile.kind
        else -> ServerKind.UNKNOWN
    }
    val effectiveHealthStatus = if (isProbingHealth) {
        DiagnosticsHealthStatus.Checking
    } else {
        healthRecord?.status ?: DiagnosticsHealthStatus.NotChecked
    }
    val effectiveServerVersion = healthRecord?.serverVersion ?: activeProfile?.lastVersion

    // Scoped capture counts match the active profile so Retry / Discard never affect other servers.
    @Suppress("UNUSED_VARIABLE")
    val observeQueue = captureCountsState
    val scopedCaptures = captureQueueCoordinator.scopedCountsFor(activeProfile?.id)

    val supportsDocScanner = remember(context) { DocumentScannerLauncher.isPlayServicesAvailable(context) }
    val supportsLiveText = remember(context) { LiveTextScannerCapabilityHelper.shouldAdvertise(context) }

    val snapshot = DiagnosticsSnapshot(
        connectivity = DiagnosticsConnectivitySnapshot(
            serverOrigin = activeProfile?.urlString,
            serverMode = effectiveServerKind,
            lastHealthLatencyMs = healthRecord?.latencyMs,
            lastHealthCheckedAtEpochMs = healthRecord?.checkedAtEpochMs,
            lastHealthStatus = effectiveHealthStatus,
            serverVersion = effectiveServerVersion,
            appVersion = AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = BuildConfig.VERSION_NAME,
                gitSha = BuildConfig.GIT_SHA,
                buildTime = BuildConfig.BUILD_TIME,
            ),
            networkState = DiagnosticsNetworkState.from(
                isOnline = connectivityUi.isOnline,
                interfaceType = connectivityUi.interfaceType,
            ),
            reconnectCount = connectivityUi.generation,
        ),
        device = DiagnosticsDeviceSnapshot(
            webViewVersion = webViewVersion,
            webViewPackage = webViewPackage,
            androidApiLevel = Build.VERSION.SDK_INT,
            androidRelease = Build.VERSION.RELEASE,
            posture = layoutProfile.layoutKind,
            windowWidthDp = layoutProfile.windowWidthDp,
            windowHeightDp = layoutProfile.windowHeightDp,
            isInMultiWindowMode = layoutProfile.isInMultiWindowMode,
            isExternalDisplay = externalDisplayMetrics.environment == DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY,
            isDeXMode = externalDisplayMetrics.environment == DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY &&
                externalDisplayMetrics.isPointerOptimized,
        ),
        cache = DiagnosticsCacheSnapshot(
            okHttpCacheDiskUsageBytes = okHttpCacheBytes,
            okHttpCacheDiskCapacityBytes = AssetCacheConfig.DISK_CACHE_CAPACITY_BYTES,
            webViewCacheDiskUsageBytes = webViewCacheBytes,
            cacheHitCount = cacheHits,
            assetPrefetchStatus = prefetchStatus,
            pendingCaptureCount = scopedCaptures.activePending,
            failedCaptureCount = scopedCaptures.activeFailed,
            otherServersCaptureCount = scopedCaptures.otherServersTotal,
            detachedCaptureCount = scopedCaptures.detachedCount,
            offlineNotesEnabled = offlineNotesState.isEnabled,
            offlineNotesCount = offlineNotesState.stats.noteCount,
            offlineNotesBytes = offlineNotesState.stats.totalBytes.toLong(),
            pendingStudySyncCount = offlineNotesState.pendingMasteryCount,
        ),
        push = DiagnosticsPushSnapshot(
            notificationAuthorization = notificationAuth,
            liveConnectionEnabled = liveConnectionState.enabled,
            liveConnectionStatus = liveConnectionState.status,
            pluggablePushState = nativePushCoordinator.pluggablePushStateFor(activeProfile),
            rawOrPrefixedToken = nativePushCoordinator.redactedTokenPrefixForDiagnostics(),
            lastRegisteredAtEpochMs = nativePushCoordinator.lastRegisteredAtEpochMsFor(activeProfile),
            activeLiveUpdateCount = activeLiveUpdateCount,
            canPostPromotedLiveUpdates = canPostPromotedLiveUpdates,
        ),
        capabilities = DiagnosticsCapabilitiesSnapshot(
            haptics = true,
            multiWindow = layoutProfile.supportsMultiWindow,
            pencilKit = supportsNativeInk,
            documentScanner = supportsDocScanner,
            liveTextScanner = supportsLiveText,
            quickLook = true,
            liveActivities = true,
            pipStatusMonitor = true,
        ),
        capturedAtEpochMs = System.currentTimeMillis(),
    )

    if (confirmingDiscardCaptures && activeProfile != null) {
        val count = snapshot.cache.totalActiveCaptureCount
        AlertDialog(
            onDismissRequest = { confirmingDiscardCaptures = false },
            title = { Text("Discard Offline Captures?") },
            text = {
                Text(
                    "Queued offline captures ($count) for the active server that have not been uploaded yet will be permanently deleted from this device.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingDiscardCaptures = false
                        if (AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)) {
                            captureQueueCoordinator.discardActiveServerCaptures(activeProfile.id)
                            onHaptic(NativeHapticStyle.WARNING)
                        }
                    },
                ) {
                    Text("Discard", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingDiscardCaptures = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .testTag("diagnostics.screen"),
        color = PocketColors.Elevated,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // Top bar
            Surface(
                color = PocketColors.Background,
                shadowElevation = 1.dp,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Box(
                    modifier = Modifier.fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    Row(
                        modifier = Modifier
                            .widthIn(max = 720.dp)
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        IconButton(
                            onClick = { refreshAll(runHealthProbe = true) },
                            enabled = !isProbingHealth && isAllowed,
                            modifier = Modifier
                                .pocketHoverAndFocusRing(shape = CircleShape, enabled = !isProbingHealth)
                                .testTag("diagnostics.refreshButton")
                                .semantics { contentDescription = "Refresh diagnostics" },
                        ) {
                            if (isProbingHealth) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh",
                                    tint = PocketColors.Accent,
                                )
                            }
                        }

                        Column(
                            modifier = Modifier.weight(1f),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(
                                text = "Diagnostics",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                            )
                            Text(
                                text = "Zero-secret health & network inspector",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                            )
                        }

                        IconButton(
                            onClick = onDismiss,
                            modifier = Modifier
                                .pocketHoverAndFocusRing(shape = CircleShape)
                                .testTag("diagnostics.doneButton")
                                .semantics { contentDescription = "Close diagnostics" },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Done",
                                tint = PocketColors.Text,
                            )
                        }
                    }
                }
            }

            LazyColumn(
                modifier = Modifier
                    .widthIn(max = 720.dp)
                    .fillMaxSize()
                    .testTag("diagnostics.list"),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // Section 1: Connectivity & Server
                item(key = "connectivity") {
                    DiagnosticsSectionCard(
                        title = "Connectivity & Server",
                        footer = "Displays origin only (never paths, query strings, or credentials). Reconnect count tracks debounced Wi-Fi, Cellular, and VPN/Tailscale transitions.",
                    ) {
                        DiagnosticsMetricRow(
                            label = "Server Origin",
                            value = snapshot.connectivity.serverOrigin ?: "None",
                            monospaced = true,
                            testTag = "diagnostics.serverOrigin",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Server Mode",
                            value = snapshot.connectivity.serverMode.displayName,
                            testTag = "diagnostics.serverMode",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 11.dp)
                                .testTag("diagnostics.healthLatency"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "/health Latency",
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.Text,
                            )
                            if (isProbingHealth) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(14.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.Accent,
                                    )
                                    Text(
                                        text = "Probing…",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                            } else {
                                val ms = snapshot.connectivity.lastHealthLatencyMs
                                if (ms != null) {
                                    Text(
                                        text = "$ms ms",
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontFamily = FontFamily.Monospace,
                                        fontWeight = FontWeight.Medium,
                                        color = PocketColors.Ok,
                                    )
                                } else {
                                    Text(
                                        text = snapshot.connectivity.lastHealthStatus.displayLabel,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = when (snapshot.connectivity.lastHealthStatus) {
                                            DiagnosticsHealthStatus.Healthy -> PocketColors.Ok
                                            is DiagnosticsHealthStatus.Failed -> PocketColors.Danger
                                            else -> PocketColors.TextDim
                                        },
                                    )
                                }
                            }
                        }
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Server Version",
                            value = snapshot.connectivity.serverVersion?.let { "v$it" } ?: "Unknown",
                            monospaced = true,
                            testTag = "diagnostics.serverVersion",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "App Version",
                            value = "v${snapshot.connectivity.appVersion}",
                            monospaced = true,
                            testTag = "diagnostics.appVersion",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 11.dp)
                                .testTag("diagnostics.networkState"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "Network Interface",
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.Text,
                            )
                            val netColor = when (snapshot.connectivity.networkState) {
                                DiagnosticsNetworkState.WIFI,
                                DiagnosticsNetworkState.WIRED,
                                DiagnosticsNetworkState.VPN_TAILSCALE,
                                -> PocketColors.Ok

                                DiagnosticsNetworkState.CELLULAR,
                                DiagnosticsNetworkState.OTHER,
                                -> PocketColors.Accent

                                DiagnosticsNetworkState.OFFLINE -> PocketColors.Danger
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(netColor),
                                )
                                Text(
                                    text = snapshot.connectivity.networkState.displayName,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = netColor,
                                )
                            }
                        }
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Reconnect Count",
                            value = snapshot.connectivity.reconnectCount.toString(),
                            monospaced = true,
                            testTag = "diagnostics.reconnectCount",
                        )
                    }
                }

                // Section 2: Device & WebView
                item(key = "device") {
                    DiagnosticsSectionCard(
                        title = "Device & WebView",
                    ) {
                        DiagnosticsMetricRow(
                            label = "Chromium WebView",
                            value = snapshot.device.webViewVersion ?: "Unknown",
                            monospaced = true,
                            testTag = "diagnostics.webViewVersion",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Android Version",
                            value = snapshot.device.androidVersionLabel,
                            monospaced = true,
                            testTag = "diagnostics.androidVersion",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        val postureDetail = buildString {
                            append(snapshot.device.postureDisplayLabel)
                            if (snapshot.device.windowWidthDp > 0 && snapshot.device.windowHeightDp > 0) {
                                append(" · ${snapshot.device.windowWidthDp}×${snapshot.device.windowHeightDp} dp")
                            }
                            if (snapshot.device.isInMultiWindowMode) append(" · Split")
                            if (snapshot.device.isDeXMode) append(" · Desktop")
                            else if (snapshot.device.isExternalDisplay) append(" · External")
                        }
                        DiagnosticsMetricRow(
                            label = "Foldable Posture",
                            value = postureDetail,
                            testTag = "diagnostics.posture",
                        )
                    }
                }

                // Section 3: Cache & Offline
                item(key = "cache") {
                    DiagnosticsSectionCard(
                        title = "Cache & Offline",
                    ) {
                        DiagnosticsMetricRow(
                            label = "Static Asset Cache",
                            value = "${DiagnosticsSanitizer.formatByteCount(snapshot.cache.okHttpCacheDiskUsageBytes)} / ${DiagnosticsSanitizer.formatByteCount(snapshot.cache.okHttpCacheDiskCapacityBytes)}",
                            monospaced = true,
                            testTag = "diagnostics.okHttpCache",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "WebView Disk Cache",
                            value = DiagnosticsSanitizer.formatByteCount(snapshot.cache.webViewCacheDiskUsageBytes),
                            monospaced = true,
                            testTag = "diagnostics.webViewCache",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Prefetch Cache Hits",
                            value = "${snapshot.cache.cacheHitCount} (this launch)",
                            monospaced = true,
                            testTag = "diagnostics.cacheHits",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Asset Prefetcher",
                            value = DiagnosticsSanitizer.formatPrefetchShortLabel(snapshot.cache.assetPrefetchStatus),
                            testTag = "diagnostics.assetPrefetch",
                        )
                        HorizontalDivider(color = PocketColors.Border)

                        // Offline capture queue with scoped Retry Now & Discard
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 11.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("diagnostics.captureQueue"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "Offline Capture Queue",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.Text,
                                )
                                Text(
                                    text = if (snapshot.cache.failedCaptureCount > 0) {
                                        "${snapshot.cache.pendingCaptureCount} pending · ${snapshot.cache.failedCaptureCount} failed"
                                    } else {
                                        "${snapshot.cache.pendingCaptureCount} pending"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = if (snapshot.cache.totalActiveCaptureCount > 0) PocketColors.Warn else PocketColors.TextDim,
                                )
                            }
                            if (snapshot.cache.otherServersCaptureCount > 0 || snapshot.cache.detachedCaptureCount > 0) {
                                val parts = buildList {
                                    if (snapshot.cache.otherServersCaptureCount > 0) {
                                        add("${snapshot.cache.otherServersCaptureCount} on other servers")
                                    }
                                    if (snapshot.cache.detachedCaptureCount > 0) {
                                        add("${snapshot.cache.detachedCaptureCount} detached")
                                    }
                                }
                                Text(
                                    text = "Other queues: ${parts.joinToString(" · ")}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    modifier = Modifier.testTag("diagnostics.otherServersCaptures"),
                                )
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(
                                    onClick = {
                                        if (isAllowed && activeProfile != null) {
                                            captureQueueCoordinator.retryActiveServerNow()
                                        }
                                    },
                                    enabled = isAllowed &&
                                        activeProfile != null &&
                                        !isFlushingCaptures &&
                                        snapshot.cache.totalActiveCaptureCount > 0,
                                    shape = RoundedCornerShape(10.dp),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("diagnostics.retryCapturesButton"),
                                ) {
                                    if (isFlushingCaptures) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(14.dp),
                                            strokeWidth = 2.dp,
                                        )
                                    } else {
                                        Icon(
                                            imageVector = Icons.Rounded.Refresh,
                                            contentDescription = null,
                                            modifier = Modifier.size(14.dp),
                                        )
                                    }
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text("Retry Now", style = MaterialTheme.typography.labelMedium)
                                }

                                OutlinedButton(
                                    onClick = {
                                        if (isAllowed && activeProfile != null && snapshot.cache.totalActiveCaptureCount > 0) {
                                            confirmingDiscardCaptures = true
                                        }
                                    },
                                    enabled = isAllowed && activeProfile != null && snapshot.cache.totalActiveCaptureCount > 0,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(
                                        1.dp,
                                        if (snapshot.cache.totalActiveCaptureCount > 0) PocketColors.Danger else PocketColors.Border,
                                    ),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("diagnostics.discardCapturesButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.DeleteOutline,
                                        contentDescription = null,
                                        tint = if (snapshot.cache.totalActiveCaptureCount > 0) PocketColors.Danger else PocketColors.TextDim,
                                        modifier = Modifier.size(14.dp),
                                    )
                                    Spacer(modifier = Modifier.width(4.dp))
                                    Text(
                                        text = "Discard",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = if (snapshot.cache.totalActiveCaptureCount > 0) PocketColors.Danger else PocketColors.TextDim,
                                    )
                                }
                            }
                        }

                        HorizontalDivider(color = PocketColors.Border)

                        // Offline notes cache stats
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 11.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("diagnostics.offlineNotes"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "Offline Notes Cache",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.Text,
                                )
                                Text(
                                    text = if (snapshot.cache.offlineNotesEnabled) {
                                        "${snapshot.cache.offlineNotesCount} note${if (snapshot.cache.offlineNotesCount == 1) "" else "s"} · ${DiagnosticsSanitizer.formatByteCount(snapshot.cache.offlineNotesBytes)}"
                                    } else {
                                        "Disabled"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = PocketColors.TextDim,
                                )
                            }
                            if (snapshot.cache.offlineNotesCount > 0 && activeProfile != null) {
                                OutlinedButton(
                                    onClick = {
                                        if (isAllowed) {
                                            offlineNotesCoordinator.clearCachedNotes(activeProfile)
                                            onHaptic(NativeHapticStyle.LIGHT)
                                        }
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, PocketColors.Danger),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("diagnostics.clearOfflineNotesButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.DeleteOutline,
                                        contentDescription = null,
                                        tint = PocketColors.Danger,
                                        modifier = Modifier.size(14.dp),
                                    )
                                    Spacer(modifier = Modifier.width(4.dp))
                                    Text(
                                        text = "Clear Cache",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = PocketColors.Danger,
                                    )
                                }
                            }
                        }
                    }
                }

                // Section 4: Push & Capabilities
                item(key = "push") {
                    DiagnosticsSectionCard(
                        title = "Push & Capabilities",
                        footer = "Shows push transport status and an 8-hex scrubbed token prefix only — never a full device token, cookie, or credential.",
                    ) {
                        DiagnosticsMetricRow(
                            label = "Notifications",
                            value = snapshot.push.notificationAuthorization.displayName,
                            testTag = "diagnostics.notificationAuth",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Push Transport",
                            value = snapshot.push.pushTransportSummary,
                            testTag = "diagnostics.pushTransport",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Token Prefix (8-hex)",
                            value = snapshot.push.tokenPrefix ?: "None",
                            monospaced = true,
                            testTag = "diagnostics.pushTokenPrefix",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Last Registered",
                            value = snapshot.push.lastRegisteredAtEpochMs?.let(DiagnosticsSanitizer::formatIso8601) ?: "Never",
                            monospaced = true,
                            testTag = "diagnostics.pushLastRegistered",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        DiagnosticsMetricRow(
                            label = "Active Live Updates",
                            value = "${snapshot.push.activeLiveUpdateCount}" + if (Build.VERSION.SDK_INT >= 36) {
                                if (snapshot.push.canPostPromotedLiveUpdates) " · Promoted ON" else " · Standard"
                            } else {
                                ""
                            },
                            monospaced = true,
                            testTag = "diagnostics.liveUpdates",
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        FlowRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp)
                                .testTag("diagnostics.capabilities"),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            for ((name, enabled) in snapshot.capabilities.orderedEntries) {
                                Surface(
                                    shape = RoundedCornerShape(999.dp),
                                    color = if (enabled) PocketColors.Ok.copy(alpha = 0.12f) else PocketColors.Elevated,
                                    border = BorderStroke(
                                        1.dp,
                                        if (enabled) PocketColors.Ok.copy(alpha = 0.35f) else PocketColors.Border,
                                    ),
                                ) {
                                    Text(
                                        text = "$name: ${if (enabled) "on" else "off"}",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = if (enabled) PocketColors.Ok else PocketColors.TextDim,
                                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                // Section 5: Copy Redacted Summary
                item(key = "copy") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = {
                                if (!isAllowed) return@Button
                                val report = snapshot.formattedSanitizedReport()
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                cm?.setPrimaryClip(ClipData.newPlainText("PocketAgent Diagnostics", report))
                                onHaptic(NativeHapticStyle.SUCCESS)
                                copiedSummary = true
                                coroutineScope.launch {
                                    delay(2_000L)
                                    copiedSummary = false
                                }
                            },
                            enabled = isAllowed,
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = if (copiedSummary) PocketColors.Ok else PocketColors.Accent,
                                contentColor = PocketColors.OnAccent,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                                .pocketHoverAndFocusRing(shape = RoundedCornerShape(14.dp), enabled = isAllowed)
                                .testTag("diagnostics.copySummaryButton"),
                        ) {
                            Icon(
                                imageVector = if (copiedSummary) Icons.Rounded.CheckCircle else Icons.Rounded.ContentCopy,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = if (copiedSummary) "Redacted Summary Copied" else "Copy Redacted Summary",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        Text(
                            text = "Copies a strictly redacted plain-text report safe for bug triage. Guaranteed zero cookies, keys, bearer prefixes, paths, prompts, or note content.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                            textAlign = TextAlign.Start,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DiagnosticsSectionCard(
    title: String,
    footer: String? = null,
    content: @Composable () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.TextDim,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                content()
            }
        }
        if (!footer.isNullOrBlank()) {
            Text(
                text = footer,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }
    }
}

@Composable
private fun DiagnosticsMetricRow(
    label: String,
    value: String,
    monospaced: Boolean = false,
    testTag: String,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 14.dp, vertical = 11.dp)
            .testTag(testTag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = PocketColors.Text,
            modifier = Modifier.padding(end = 12.dp),
        )
        Text(
            text = value,
            style = if (monospaced) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
            fontFamily = if (monospaced) FontFamily.Monospace else FontFamily.Default,
            color = PocketColors.TextDim,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}

private fun resolveNotificationAuthStatus(
    localNotificationManager: LocalNotificationManager,
): DiagnosticsNotificationAuthStatus = when {
    localNotificationManager.hasNotificationPermission() -> DiagnosticsNotificationAuthStatus.AUTHORIZED
    localNotificationManager.hasRequestedPermissionOnce() -> DiagnosticsNotificationAuthStatus.DENIED
    else -> DiagnosticsNotificationAuthStatus.NOT_REQUESTED
}

private fun resolveChromiumWebViewInfo(context: Context): Pair<String?, String?> {
    val pkg = try {
        WebViewCompat.getCurrentWebViewPackage(context)
    } catch (_: Throwable) {
        null
    }
    val pkgVersion = DiagnosticsSanitizer.sanitizeVersion(pkg?.versionName)
    val pkgName = DiagnosticsSanitizer.sanitizePackageName(pkg?.packageName)
    if (pkgVersion != null) {
        return pkgVersion to pkgName
    }
    val uaVersion = try {
        DiagnosticsSanitizer.extractChromiumVersionFromUserAgent(WebSettings.getDefaultUserAgent(context))
    } catch (_: Throwable) {
        null
    }
    return uaVersion to pkgName
}
