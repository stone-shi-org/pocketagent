package com.shifamily.pocketagent.core

import java.net.URI
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

// ---- Diagnostics Enums ----

/** Human-readable live `ConnectivityManager` network state displayed in Diagnostics (PA-386). */
enum class DiagnosticsNetworkState(val displayName: String) {
    WIFI("Wi-Fi"),
    CELLULAR("Cellular"),
    VPN_TAILSCALE("VPN/Tailscale"),
    WIRED("Wired"),
    OTHER("Online (Other)"),
    OFFLINE("Offline");

    val isOnline: Boolean
        get() = this != OFFLINE

    companion object {
        fun from(isOnline: Boolean, interfaceType: NetworkInterfaceType): DiagnosticsNetworkState {
            if (!isOnline) return OFFLINE
            return when (interfaceType) {
                NetworkInterfaceType.WIFI -> WIFI
                NetworkInterfaceType.CELLULAR -> CELLULAR
                NetworkInterfaceType.VPN -> VPN_TAILSCALE
                NetworkInterfaceType.WIRED -> WIRED
                NetworkInterfaceType.OTHER -> OTHER
                NetworkInterfaceType.NONE -> OFFLINE
            }
        }
    }
}

/** Sanitized outcome of the latest `GET /health` probe. */
sealed class DiagnosticsHealthStatus {
    data object NotChecked : DiagnosticsHealthStatus()
    data object Checking : DiagnosticsHealthStatus()
    data object Healthy : DiagnosticsHealthStatus()
    data class Failed(val reason: String) : DiagnosticsHealthStatus()

    val displayLabel: String
        get() = when (this) {
            NotChecked -> "Not checked"
            Checking -> "Checking…"
            Healthy -> "Healthy"
            is Failed -> "Failed (${DiagnosticsSanitizer.sanitizeShortReason(reason)})"
        }

    companion object {
        fun fromFailure(failure: HealthProbeFailure): DiagnosticsHealthStatus = when (val k = failure.kind) {
            HealthProbeErrorKind.InvalidUrl -> Failed("Invalid URL")
            HealthProbeErrorKind.TlsError -> Failed("TLS error")
            HealthProbeErrorKind.CrossOriginRedirect -> Failed("Cross-origin redirect blocked")
            HealthProbeErrorKind.Offline -> Failed("Offline")
            HealthProbeErrorKind.Unreachable -> Failed("Unreachable")
            HealthProbeErrorKind.Timeout -> Failed("Timed out")
            HealthProbeErrorKind.LocalNetworkPermission -> Failed("Local network permission needed")
            is HealthProbeErrorKind.HttpStatus -> Failed("HTTP ${k.code}")
            HealthProbeErrorKind.UnexpectedResponse -> Failed("Unexpected response")
        }
    }
}

/** Platform-neutral mirror of Android notification permission state. */
enum class DiagnosticsNotificationAuthStatus(val displayName: String) {
    AUTHORIZED("Authorized"),
    DENIED("Denied"),
    NOT_REQUESTED("Not Requested"),
    UNKNOWN("Unknown"),
}

/** Sanitized state of pluggable FCM / UnifiedPush device registration (never holds raw tokens). */
sealed class DiagnosticsPluggablePushState {
    data object NotRegistered : DiagnosticsPluggablePushState()
    data object TokenPendingSync : DiagnosticsPluggablePushState()
    data object Registered : DiagnosticsPluggablePushState()
    data class Failed(val reason: String) : DiagnosticsPluggablePushState()

    val displayLabel: String
        get() = when (this) {
            NotRegistered -> "Not registered"
            TokenPendingSync -> "Token ready (pending sync)"
            Registered -> "Registered"
            is Failed -> "Error (${DiagnosticsSanitizer.sanitizeShortReason(reason)})"
        }
}

// ---- Section Snapshots (never retain unsanitized inputs in memory) ----

class DiagnosticsConnectivitySnapshot(
    serverOrigin: String?,
    val serverMode: ServerKind = ServerKind.UNKNOWN,
    lastHealthLatencyMs: Int? = null,
    val lastHealthCheckedAtEpochMs: Long? = null,
    lastHealthStatus: DiagnosticsHealthStatus = DiagnosticsHealthStatus.NotChecked,
    serverVersion: String? = null,
    appVersion: String = "0.1.0",
    val networkState: DiagnosticsNetworkState = DiagnosticsNetworkState.OFFLINE,
    reconnectCount: Int = 0,
) {
    /** Origin-only URL (`scheme://host[:port]`) — never path, query, fragment, or userinfo. */
    val serverOrigin: String? = DiagnosticsSanitizer.originOnly(serverOrigin)
    val lastHealthLatencyMs: Int? = lastHealthLatencyMs?.coerceAtLeast(0)
    val lastHealthStatus: DiagnosticsHealthStatus = when (lastHealthStatus) {
        is DiagnosticsHealthStatus.Failed ->
            DiagnosticsHealthStatus.Failed(DiagnosticsSanitizer.sanitizeShortReason(lastHealthStatus.reason))
        else -> lastHealthStatus
    }
    val serverVersion: String? = DiagnosticsSanitizer.sanitizeVersion(serverVersion)
    val appVersion: String = DiagnosticsSanitizer.sanitizeVersion(appVersion) ?: "unknown"
    val reconnectCount: Int = reconnectCount.coerceAtLeast(0)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DiagnosticsConnectivitySnapshot) return false
        return serverOrigin == other.serverOrigin &&
            serverMode == other.serverMode &&
            lastHealthLatencyMs == other.lastHealthLatencyMs &&
            lastHealthCheckedAtEpochMs == other.lastHealthCheckedAtEpochMs &&
            lastHealthStatus == other.lastHealthStatus &&
            serverVersion == other.serverVersion &&
            appVersion == other.appVersion &&
            networkState == other.networkState &&
            reconnectCount == other.reconnectCount
    }

    override fun hashCode(): Int {
        var result = serverOrigin?.hashCode() ?: 0
        result = 31 * result + serverMode.hashCode()
        result = 31 * result + (lastHealthLatencyMs ?: 0)
        result = 31 * result + (lastHealthCheckedAtEpochMs?.hashCode() ?: 0)
        result = 31 * result + lastHealthStatus.hashCode()
        result = 31 * result + (serverVersion?.hashCode() ?: 0)
        result = 31 * result + appVersion.hashCode()
        result = 31 * result + networkState.hashCode()
        result = 31 * result + reconnectCount
        return result
    }
}

/** Android-specific runtime & posture metadata surfaced in Diagnostics (PA-386). */
class DiagnosticsDeviceSnapshot(
    webViewVersion: String? = null,
    webViewPackage: String? = null,
    androidApiLevel: Int = 0,
    androidRelease: String? = null,
    val posture: DeviceLayoutKind = DeviceLayoutKind.PHONE,
    windowWidthDp: Int = 0,
    windowHeightDp: Int = 0,
    val isInMultiWindowMode: Boolean = false,
    val isExternalDisplay: Boolean = false,
    val isDeXMode: Boolean = false,
) {
    val webViewVersion: String? = DiagnosticsSanitizer.sanitizeVersion(webViewVersion)
    val webViewPackage: String? = DiagnosticsSanitizer.sanitizePackageName(webViewPackage)
    val androidApiLevel: Int = androidApiLevel.coerceAtLeast(0)
    val androidRelease: String? = DiagnosticsSanitizer.sanitizeVersion(androidRelease)
    val windowWidthDp: Int = windowWidthDp.coerceAtLeast(0)
    val windowHeightDp: Int = windowHeightDp.coerceAtLeast(0)

    val postureDisplayLabel: String
        get() = when (posture) {
            DeviceLayoutKind.PHONE -> "Phone"
            DeviceLayoutKind.FOLD_CLOSED -> "Foldable (Closed)"
            DeviceLayoutKind.FOLD_OPEN -> "Foldable (Open)"
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP -> "Foldable (Tabletop)"
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK -> "Foldable (Book)"
            DeviceLayoutKind.TABLET -> "Tablet"
        }

    val androidVersionLabel: String
        get() = when {
            androidApiLevel > 0 && androidRelease != null -> "API $androidApiLevel (Android $androidRelease)"
            androidApiLevel > 0 -> "API $androidApiLevel"
            androidRelease != null -> "Android $androidRelease"
            else -> "Unknown"
        }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DiagnosticsDeviceSnapshot) return false
        return webViewVersion == other.webViewVersion &&
            webViewPackage == other.webViewPackage &&
            androidApiLevel == other.androidApiLevel &&
            androidRelease == other.androidRelease &&
            posture == other.posture &&
            windowWidthDp == other.windowWidthDp &&
            windowHeightDp == other.windowHeightDp &&
            isInMultiWindowMode == other.isInMultiWindowMode &&
            isExternalDisplay == other.isExternalDisplay &&
            isDeXMode == other.isDeXMode
    }

    override fun hashCode(): Int {
        var result = webViewVersion?.hashCode() ?: 0
        result = 31 * result + (webViewPackage?.hashCode() ?: 0)
        result = 31 * result + androidApiLevel
        result = 31 * result + (androidRelease?.hashCode() ?: 0)
        result = 31 * result + posture.hashCode()
        result = 31 * result + windowWidthDp
        result = 31 * result + windowHeightDp
        result = 31 * result + isInMultiWindowMode.hashCode()
        result = 31 * result + isExternalDisplay.hashCode()
        result = 31 * result + isDeXMode.hashCode()
        return result
    }
}

class DiagnosticsCacheSnapshot(
    okHttpCacheDiskUsageBytes: Long = 0L,
    okHttpCacheDiskCapacityBytes: Long = AssetCacheConfig.DISK_CACHE_CAPACITY_BYTES,
    webViewCacheDiskUsageBytes: Long = 0L,
    cacheHitCount: Long = 0L,
    val assetPrefetchStatus: AssetPrefetchRunStatus = AssetPrefetchRunStatus.NeverRun,
    pendingCaptureCount: Int = 0,
    failedCaptureCount: Int = 0,
    /** Queued/failed captures belonging to non-active saved servers (not affected by active-server actions). */
    otherServersCaptureCount: Int = 0,
    detachedCaptureCount: Int = 0,
    val offlineNotesEnabled: Boolean = false,
    offlineNotesCount: Int = 0,
    offlineNotesBytes: Long = 0L,
    pendingStudySyncCount: Int = 0,
) {
    val okHttpCacheDiskUsageBytes: Long = okHttpCacheDiskUsageBytes.coerceAtLeast(0L)
    val okHttpCacheDiskCapacityBytes: Long = okHttpCacheDiskCapacityBytes.coerceAtLeast(0L)
    val webViewCacheDiskUsageBytes: Long = webViewCacheDiskUsageBytes.coerceAtLeast(0L)
    val cacheHitCount: Long = cacheHitCount.coerceAtLeast(0L)
    val pendingCaptureCount: Int = pendingCaptureCount.coerceAtLeast(0)
    val failedCaptureCount: Int = failedCaptureCount.coerceAtLeast(0)
    val otherServersCaptureCount: Int = otherServersCaptureCount.coerceAtLeast(0)
    val detachedCaptureCount: Int = detachedCaptureCount.coerceAtLeast(0)
    val offlineNotesCount: Int = offlineNotesCount.coerceAtLeast(0)
    val offlineNotesBytes: Long = offlineNotesBytes.coerceAtLeast(0L)
    val pendingStudySyncCount: Int = pendingStudySyncCount.coerceAtLeast(0)

    val totalActiveCaptureCount: Int
        get() = pendingCaptureCount + failedCaptureCount

    val totalCacheDiskBytes: Long
        get() = okHttpCacheDiskUsageBytes + webViewCacheDiskUsageBytes

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DiagnosticsCacheSnapshot) return false
        return okHttpCacheDiskUsageBytes == other.okHttpCacheDiskUsageBytes &&
            okHttpCacheDiskCapacityBytes == other.okHttpCacheDiskCapacityBytes &&
            webViewCacheDiskUsageBytes == other.webViewCacheDiskUsageBytes &&
            cacheHitCount == other.cacheHitCount &&
            assetPrefetchStatus == other.assetPrefetchStatus &&
            pendingCaptureCount == other.pendingCaptureCount &&
            failedCaptureCount == other.failedCaptureCount &&
            otherServersCaptureCount == other.otherServersCaptureCount &&
            detachedCaptureCount == other.detachedCaptureCount &&
            offlineNotesEnabled == other.offlineNotesEnabled &&
            offlineNotesCount == other.offlineNotesCount &&
            offlineNotesBytes == other.offlineNotesBytes &&
            pendingStudySyncCount == other.pendingStudySyncCount
    }

    override fun hashCode(): Int {
        var result = okHttpCacheDiskUsageBytes.hashCode()
        result = 31 * result + okHttpCacheDiskCapacityBytes.hashCode()
        result = 31 * result + webViewCacheDiskUsageBytes.hashCode()
        result = 31 * result + cacheHitCount.hashCode()
        result = 31 * result + assetPrefetchStatus.hashCode()
        result = 31 * result + pendingCaptureCount
        result = 31 * result + failedCaptureCount
        result = 31 * result + otherServersCaptureCount
        result = 31 * result + detachedCaptureCount
        result = 31 * result + offlineNotesEnabled.hashCode()
        result = 31 * result + offlineNotesCount
        result = 31 * result + offlineNotesBytes.hashCode()
        result = 31 * result + pendingStudySyncCount
        return result
    }
}

class DiagnosticsPushSnapshot(
    val notificationAuthorization: DiagnosticsNotificationAuthStatus = DiagnosticsNotificationAuthStatus.UNKNOWN,
    val liveConnectionEnabled: Boolean = false,
    val liveConnectionStatus: LiveConnectionStatus = LiveConnectionStatus.OFF,
    pluggablePushState: DiagnosticsPluggablePushState = DiagnosticsPluggablePushState.NotRegistered,
    /** Raw or already-redacted push token; NEVER retained in memory — only the 8-hex prefix is stored. */
    rawOrPrefixedToken: String? = null,
    val lastRegisteredAtEpochMs: Long? = null,
    activeLiveUpdateCount: Int = 0,
    val canPostPromotedLiveUpdates: Boolean = false,
) {
    val pluggablePushState: DiagnosticsPluggablePushState = when (pluggablePushState) {
        is DiagnosticsPluggablePushState.Failed ->
            DiagnosticsPluggablePushState.Failed(DiagnosticsSanitizer.sanitizeShortReason(pluggablePushState.reason))
        else -> pluggablePushState
    }

    /** Strictly an 8-hex-character prefix + ellipsis (`a1b2c3d4…`), never a full token or secret. */
    val tokenPrefix: String? = DiagnosticsSanitizer.redactedTokenPrefix(rawOrPrefixedToken)
    val activeLiveUpdateCount: Int = activeLiveUpdateCount.coerceAtLeast(0)

    val liveConnectionTransportLabel: String
        get() = when (liveConnectionStatus) {
            LiveConnectionStatus.OFF -> if (liveConnectionEnabled) "Background SSE (Idle)" else "Background SSE (Off)"
            LiveConnectionStatus.CONNECTING -> "Background SSE (Connecting)"
            LiveConnectionStatus.CONNECTED -> "Background SSE (Connected)"
            LiveConnectionStatus.RECONNECTING -> "Background SSE (Reconnecting)"
            LiveConnectionStatus.PAUSED_APP_LOCK -> "Background SSE (Paused - App Lock)"
            LiveConnectionStatus.AUTH_REQUIRED -> "Background SSE (Sign-in required)"
        }

    val pushTransportSummary: String
        get() = when (pluggablePushState) {
            DiagnosticsPluggablePushState.NotRegistered -> liveConnectionTransportLabel
            else -> "$liveConnectionTransportLabel · FCM/UnifiedPush (${pluggablePushState.displayLabel})"
        }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DiagnosticsPushSnapshot) return false
        return notificationAuthorization == other.notificationAuthorization &&
            liveConnectionEnabled == other.liveConnectionEnabled &&
            liveConnectionStatus == other.liveConnectionStatus &&
            pluggablePushState == other.pluggablePushState &&
            tokenPrefix == other.tokenPrefix &&
            lastRegisteredAtEpochMs == other.lastRegisteredAtEpochMs &&
            activeLiveUpdateCount == other.activeLiveUpdateCount &&
            canPostPromotedLiveUpdates == other.canPostPromotedLiveUpdates
    }

    override fun hashCode(): Int {
        var result = notificationAuthorization.hashCode()
        result = 31 * result + liveConnectionEnabled.hashCode()
        result = 31 * result + liveConnectionStatus.hashCode()
        result = 31 * result + pluggablePushState.hashCode()
        result = 31 * result + (tokenPrefix?.hashCode() ?: 0)
        result = 31 * result + (lastRegisteredAtEpochMs?.hashCode() ?: 0)
        result = 31 * result + activeLiveUpdateCount
        result = 31 * result + canPostPromotedLiveUpdates.hashCode()
        return result
    }
}

data class DiagnosticsCapabilitiesSnapshot(
    val haptics: Boolean = true,
    val multiWindow: Boolean = false,
    val pencilKit: Boolean = false,
    val documentScanner: Boolean = false,
    val liveTextScanner: Boolean = false,
    val quickLook: Boolean = true,
    val liveActivities: Boolean = true,
    val pipStatusMonitor: Boolean = true,
) {
    val orderedEntries: List<Pair<String, Boolean>>
        get() = listOf(
            "haptics" to haptics,
            "multiWindow" to multiWindow,
            "pencilKit" to pencilKit,
            "documentScanner" to documentScanner,
            "liveTextScanner" to liveTextScanner,
            "quickLook" to quickLook,
            "liveActivities" to liveActivities,
            "pipStatusMonitor" to pipStatusMonitor,
        )
}

/**
 * Complete, strictly sanitized on-device diagnostics snapshot (PA-386, mirrors iOS PA-359).
 *
 * Privacy & security invariants:
 * - Contains ONLY operational metadata (origin-only URL, Chromium WebView version, Android API
 *   level & foldable posture, network interface & reconnect counter, cache sizes, offline queue
 *   counts, push transport state & 8-hex scrubbed token prefix, active Live Updates count, and
 *   native capability flags).
 * - NEVER holds or outputs raw tokens, cookies, `Authorization` / `Bearer` prefixes, filesystem
 *   or URL paths, host credentials, terminal output, chat transcripts, prompts, or note content.
 */
data class DiagnosticsSnapshot(
    val connectivity: DiagnosticsConnectivitySnapshot,
    val device: DiagnosticsDeviceSnapshot = DiagnosticsDeviceSnapshot(),
    val cache: DiagnosticsCacheSnapshot = DiagnosticsCacheSnapshot(),
    val push: DiagnosticsPushSnapshot = DiagnosticsPushSnapshot(),
    val capabilities: DiagnosticsCapabilitiesSnapshot = DiagnosticsCapabilitiesSnapshot(),
    val capturedAtEpochMs: Long = System.currentTimeMillis(),
) {
    /**
     * Formats a deterministic, strictly redacted plain-text diagnostic report safe to copy
     * to the Android clipboard and paste into bug reports.
     */
    fun formattedSanitizedReport(): String {
        val originText = connectivity.serverOrigin ?: "None"
        val latencyText = connectivity.lastHealthLatencyMs?.let { "$it ms" } ?: "N/A"
        val healthCheckedText = connectivity.lastHealthCheckedAtEpochMs
            ?.let(DiagnosticsSanitizer::formatIso8601) ?: "Never"
        val serverVersionText = connectivity.serverVersion ?: "Unknown"

        val webViewVersionText = device.webViewVersion ?: "Unknown"
        val windowSizeText = if (device.windowWidthDp > 0 && device.windowHeightDp > 0) {
            "${device.windowWidthDp}x${device.windowHeightDp} dp"
        } else {
            "Unknown"
        }
        val displayExtras = buildList {
            if (device.isInMultiWindowMode) add("multi-window")
            if (device.isExternalDisplay) add("external-display")
            if (device.isDeXMode) add("desktop-mode")
        }
        val postureLine = if (displayExtras.isEmpty()) {
            "${device.postureDisplayLabel} ($windowSizeText)"
        } else {
            "${device.postureDisplayLabel} ($windowSizeText, ${displayExtras.joinToString(", ")})"
        }

        val okHttpUsed = DiagnosticsSanitizer.formatByteCount(cache.okHttpCacheDiskUsageBytes)
        val okHttpCap = DiagnosticsSanitizer.formatByteCount(cache.okHttpCacheDiskCapacityBytes)
        val webViewCacheUsed = DiagnosticsSanitizer.formatByteCount(cache.webViewCacheDiskUsageBytes)
        val offlineNotesBytesText = DiagnosticsSanitizer.formatByteCount(cache.offlineNotesBytes)
        val offlineNotesModeText = if (cache.offlineNotesEnabled) "Enabled" else "Disabled"

        val queueDetail = buildString {
            append("${cache.pendingCaptureCount} pending, ${cache.failedCaptureCount} failed")
            val extras = buildList {
                if (cache.otherServersCaptureCount > 0) {
                    add("${cache.otherServersCaptureCount} on other servers")
                }
                if (cache.detachedCaptureCount > 0) {
                    add("${cache.detachedCaptureCount} detached")
                }
            }
            if (extras.isNotEmpty()) {
                append(" (${extras.joinToString(", ")})")
            }
        }

        val tokenPrefixText = push.tokenPrefix ?: "None"
        val lastSyncedText = push.lastRegisteredAtEpochMs
            ?.let(DiagnosticsSanitizer::formatIso8601) ?: "Never"
        val capabilitiesText = capabilities.orderedEntries
            .joinToString(", ") { (name, enabled) -> "$name=${if (enabled) "on" else "off"}" }

        val lines = listOf(
            "PocketAgent Diagnostics (Redacted)",
            "Captured: ${DiagnosticsSanitizer.formatIso8601(capturedAtEpochMs)}",
            "",
            "[Connectivity & Server]",
            "Server Origin: $originText",
            "Server Mode: ${connectivity.serverMode.displayName}",
            "Health Status: ${connectivity.lastHealthStatus.displayLabel}",
            "Last /health Latency: $latencyText",
            "Last /health Check: $healthCheckedText",
            "Server Version: $serverVersionText",
            "App Version: ${connectivity.appVersion}",
            "Network State: ${connectivity.networkState.displayName}",
            "Reconnect Counter: ${connectivity.reconnectCount}",
            "",
            "[Device & WebView]",
            "Chromium WebView: $webViewVersionText",
            "Android Version: ${device.androidVersionLabel}",
            "Form Factor & Posture: $postureLine",
            "",
            "[Cache & Offline]",
            "Static Asset Cache: $okHttpUsed / $okHttpCap",
            "WebView Disk Cache: $webViewCacheUsed",
            "Prefetch Cache Hits (This Launch): ${cache.cacheHitCount}",
            "Asset Prefetcher: ${DiagnosticsSanitizer.formatPrefetchReportLabel(cache.assetPrefetchStatus)}",
            "Offline Capture Queue (Active Server): $queueDetail",
            "Offline Notes Cache: $offlineNotesModeText (${cache.offlineNotesCount} notes, $offlineNotesBytesText, ${cache.pendingStudySyncCount} study sync pending)",
            "",
            "[Push & Capabilities]",
            "Notifications: ${push.notificationAuthorization.displayName}",
            "Push Transport: ${push.pushTransportSummary}",
            "Push Token Prefix: $tokenPrefixText",
            "Push Last Registered (Active Server): $lastSyncedText",
            "Active Live Updates: ${push.activeLiveUpdateCount}",
            "Promoted Live Updates: ${if (push.canPostPromotedLiveUpdates) "Enabled" else "Unavailable"}",
            "Capabilities: $capabilitiesText",
        )

        return DiagnosticsSanitizer.scrubReportText(lines.joinToString("\n"))
    }
}

// ---- Strict Sanitizer & Redactor ----

/**
 * Defense-in-depth sanitizer ensuring zero credentials, cookies, raw tokens, `Authorization` /
 * `Bearer` prefixes, filesystem/URL paths, or user prompts/note content can leak through
 * [DiagnosticsSnapshot] or copied bug-triage summaries.
 */
object DiagnosticsSanitizer {
    const val TOKEN_PREFIX_HEX_LENGTH: Int = 8
    const val MAX_SHORT_REASON_LENGTH: Int = 64
    const val MAX_VERSION_LENGTH: Int = 64
    const val MAX_PACKAGE_NAME_LENGTH: Int = 80

    private val isoFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneOffset.UTC)

    private val forbiddenSubstringsLower: List<String> = listOf(
        "authorization:",
        "authorization ",
        "bearer ",
        "basic ",
        "cookie:",
        "set-cookie:",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "sessionid=",
        "connect.sid=",
        "-----begin",
        "password=",
        "passwd=",
        "secret=",
        "token=",
        "apikey=",
        "api_key=",
        "access_token=",
        "refresh_token=",
        "private_key=",
    )

    /**
     * Credential prefixes anchored at token boundaries so hostnames like `desk-host.local`
     * never false-positive while real tokens (`pah_...`, `pam_...`, `ghp_...`, `AIza...`)
     * are always redacted.
     */
    private val boundarySecretPrefixesLower: List<String> = listOf(
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "aiza",
    )

    /** Shell/prompt content markers blocked inside short diagnostic reason labels. */
    private val promptOrShellMarkersLower: List<String> = listOf(
        "rm -rf",
        "sudo ",
        "curl ",
        "wget ",
        "chmod ",
        "id_rsa",
        "prompt:",
        "user prompt",
        "system prompt",
        "transcript:",
        "note:",
    )

    /** Sensitive OS filesystem roots & home path markers that must never appear in diagnostics. */
    private val filesystemPathRegex = Regex(
        """(?i)(?:^|[\s"'(\[=:])(?:/(?:data|home|users|etc|tmp|var|proc|sys|storage|sdcard|mnt|opt|root|usr|bin|sbin|private|library)/|~/|[A-Za-z]:\\|\\\\[A-Za-z0-9._-]+\\)""",
    )

    /** Matches an HTTP(S) URL carrying userinfo, a non-empty path, query string, or fragment. */
    private val urlWithPathQueryOrAuthRegex = Regex(
        """(?i)https?://(?:[^\s/]+@|[^\s/?#]+(?:/[^\s]+|\?[^\s]*|#[^\s]*))""",
    )

    /** Allowlisted safe Android WebView package name syntax (`com.google.android.webview`). */
    private val packageNameRegex = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*){1,6}$")

    /**
     * Extracts strictly `scheme://host[:port]` from an arbitrary URL string, stripping
     * userinfo, path, query parameters, and fragments. Rejects non-HTTP(S) schemes and
     * invalid hosts.
     */
    fun originOnly(rawUrlString: String?): String? {
        if (rawUrlString == null) return null
        val trimmed = rawUrlString.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\r' || it == '\n' }) {
            return null
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val rawHost = uri.host?.lowercase() ?: return null
        if (rawHost.isEmpty()) return null
        val port = uri.port
        if (port != -1 && port !in 1..65535) return null

        val formattedHost = if (rawHost.contains(':') && !rawHost.startsWith("[")) "[$rawHost]" else rawHost
        val defaultPort = if (scheme == "https") 443 else 80
        return if (port == -1 || port == defaultPort) {
            "$scheme://$formattedHost"
        } else {
            "$scheme://$formattedHost:$port"
        }
    }

    /**
     * Reduces a raw hex push device token (32..512 hex chars) or already-redacted 8-hex prefix
     * (`00112233…` / `00112233...`) to a strictly scrubbed 8-hex-character prefix + ellipsis.
     *
     * Rejects non-hex strings so arbitrary secrets, cookies, bearer tokens, or prompts can
     * never be partially echoed.
     */
    fun redactedTokenPrefix(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null

        if (trimmed.endsWith("…")) {
            val core = trimmed.dropLast(1)
            return if (isExactlyPrefixHex(core)) "${core.lowercase()}…" else null
        }
        if (trimmed.endsWith("...")) {
            val core = trimmed.dropLast(3)
            return if (isExactlyPrefixHex(core)) "${core.lowercase()}…" else null
        }

        if (trimmed.length !in 32..512) return null
        if (!trimmed.all(::isHexChar)) return null
        return "${trimmed.take(TOKEN_PREFIX_HEX_LENGTH).lowercase()}…"
    }

    /**
     * Produces a deterministic 8-hex scrubbed SHA-256 prefix (`a1b2c3d4…`) for non-hex
     * Android push tokens (such as FCM / UnifiedPush registration tokens) without ever
     * echoing a single character of the underlying token.
     */
    fun sha256PrefixHex(rawToken: String?): String? {
        if (rawToken == null) return null
        val trimmed = rawToken.trim()
        if (!NativePushRegistrationState.isValidAndroidDeviceToken(trimmed)) return null
        if (containsBoundarySecretPrefix(trimmed.lowercase()) ||
            containsSkSecretToken(trimmed.lowercase()) ||
            containsJwt(trimmed)
        ) {
            return null
        }
        if (trimmed.length in 32..512 && trimmed.all(::isHexChar)) {
            return "${trimmed.take(TOKEN_PREFIX_HEX_LENGTH).lowercase()}…"
        }
        val digest = MessageDigest.getInstance("SHA-256").digest(trimmed.toByteArray(Charsets.UTF_8))
        val hex = StringBuilder(TOKEN_PREFIX_HEX_LENGTH)
        for (i in 0 until (TOKEN_PREFIX_HEX_LENGTH / 2)) {
            val b = digest[i].toInt() and 0xff
            hex.append(HEX_DIGITS[b ushr 4])
            hex.append(HEX_DIGITS[b and 0x0f])
        }
        return "$hex…"
    }

    /**
     * Validates a short semver/WebView/OS version string (`134.0.6998.135`, `0.1.0-rc.1`)
     * or a formatted native build version (`0.1.0 (c658852 · 2027-01-01 07:44 PST)`, `0.1.0 (dev)`).
     */
    fun sanitizeVersion(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_VERSION_LENGTH) return null
        if (containsSensitivePattern(trimmed) || containsDisallowedPathOrUrl(trimmed)) return null
        if (isBareVersionToken(trimmed) || isFormattedBuildVersion(trimmed)) {
            return trimmed
        }
        return null
    }

    private val bareVersionTokenRegex = Regex("^[0-9A-Za-z._+-]{1,40}$")
    private val timeZoneSuffixRegex = Regex(
        "^(?:Z|[A-Z][A-Za-z]{1,4}|(?:GMT|UTC)[+-][0-9]{1,2}(?::[0-9]{2})?|[+-][0-9]{2}:?[0-9]{2})$",
    )
    private val formattedBuildVersionRegex = Regex(
        "^[0-9A-Za-z._+-]{1,24} \\([0-9A-Za-z._-]{1,16}(?: · (?:[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} (?:Z|[A-Z][A-Za-z]{1,4}|(?:GMT|UTC)[+-][0-9]{1,2}(?::[0-9]{2})?|[+-][0-9]{2}:?[0-9]{2})|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z))?\\)$",
    )

    fun isValidTimeZoneSuffix(value: String): Boolean =
        value.length in 1..12 && timeZoneSuffixRegex.matches(value)

    private fun isBareVersionToken(value: String): Boolean =
        bareVersionTokenRegex.matches(value)

    private fun isFormattedBuildVersion(value: String): Boolean =
        formattedBuildVersionRegex.matches(value)

    /** Validates an Android WebView package name (`com.google.android.webview`). */
    fun sanitizePackageName(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_PACKAGE_NAME_LENGTH) return null
        if (containsSensitivePattern(trimmed)) return null
        return if (packageNameRegex.matches(trimmed)) trimmed else null
    }

    /**
     * Extracts a clean Chromium version token (e.g. `134.0.6998.135`) from a WebView
     * `User-Agent` string when `WebViewCompat.getCurrentWebViewPackage` is unavailable.
     */
    fun extractChromiumVersionFromUserAgent(userAgent: String?): String? {
        if (userAgent.isNullOrBlank()) return null
        val match = Regex("""Chrome/([0-9]+(?:\.[0-9]+){1,4})""").find(userAgent) ?: return null
        return sanitizeVersion(match.groupValues[1])
    }

    /**
     * Sanitizes a short diagnostic status/error label, replacing multi-line content (notes,
     * prompts, stack traces), sensitive patterns, raw URLs, filesystem paths, or shell/prompt
     * snippets with `[redacted]`.
     */
    fun sanitizeShortReason(raw: String?, maxLength: Int = MAX_SHORT_REASON_LENGTH): String {
        if (raw == null) return "Unknown"
        // Multi-line inputs are never legitimate short status labels (notes/prompts/PEMs/stack traces).
        if (raw.contains('\n') || raw.contains('\r')) {
            return "[redacted]"
        }
        val sb = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                ch.code < 0x20 || ch.code == 0x7f || (ch.code in 0x80..0x9f) -> i += 1
                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                        sb.append(ch).append(raw[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                }
                Character.isLowSurrogate(ch) -> i += 1
                else -> {
                    sb.append(ch)
                    i += 1
                }
            }
        }
        val collapsed = sb.toString().trim()
        if (collapsed.isEmpty()) return "Unknown"
        if (containsSensitivePattern(collapsed) || containsDisallowedPathOrUrl(collapsed)) {
            return "[redacted]"
        }
        val lower = collapsed.lowercase()
        if (lower.contains("http://") || lower.contains("https://") || lower.contains("://")) {
            return "[redacted]"
        }
        if (promptOrShellMarkersLower.any { lower.contains(it) }) {
            return "[redacted]"
        }
        val limit = maxOf(8, maxLength)
        return if (collapsed.length <= limit) {
            collapsed
        } else {
            collapsed.take(limit - 1) + "…"
        }
    }

    /**
     * Returns `true` if [text] contains any known secret, credential, cookie,
     * `Authorization`/`Bearer` prefix, JWT, PEM block, or long raw hex/opaque secret.
     */
    fun containsSensitivePattern(text: String): Boolean {
        val lower = text.lowercase()
        for (needle in forbiddenSubstringsLower) {
            if (lower.contains(needle)) return true
        }
        if (containsBoundarySecretPrefix(lower)) return true
        if (containsSkSecretToken(lower)) return true
        if (containsJwt(text)) return true
        if (containsLongHexRun(text, minLength = 24)) return true
        if (containsLongOpaqueToken(text, minLength = 40)) return true
        return false
    }

    /**
     * Returns `true` if [text] contains a filesystem path (`/data/...`, `/home/...`,
     * `~/.ssh/...`, `C:\...`) or a URL carrying userinfo, a path, query string, or fragment.
     */
    fun containsDisallowedPathOrUrl(text: String): Boolean {
        if (filesystemPathRegex.containsMatchIn(text)) return true
        if (urlWithPathQueryOrAuthRegex.containsMatchIn(text)) return true
        return false
    }

    /**
     * Final defense-in-depth scrubber applied to the full plain-text summary.
     * Any line matching a sensitive pattern or disallowed path/URL has its value replaced
     * with `[redacted]`.
     */
    fun scrubReportText(text: String): String {
        val lines = text.split('\n')
        return lines.joinToString("\n") { line ->
            if (!containsSensitivePattern(line) && !containsDisallowedPathOrUrl(line)) {
                line
            } else {
                val colonIdx = line.indexOf(':')
                if (colonIdx > 0) {
                    val label = line.substring(0, colonIdx + 1)
                    if (!containsSensitivePattern(label) && !containsDisallowedPathOrUrl(label)) {
                        "$label [redacted]"
                    } else {
                        "[redacted]"
                    }
                } else {
                    "[redacted]"
                }
            }
        }
    }

    fun formatPrefetchShortLabel(status: AssetPrefetchRunStatus): String = when (status) {
        AssetPrefetchRunStatus.NeverRun -> "Not run"
        is AssetPrefetchRunStatus.Running -> {
            val count = maxOf(0, status.targetCount)
            "Warming $count asset${if (count == 1) "" else "s"}…"
        }
        is AssetPrefetchRunStatus.Completed ->
            "Warmed ${maxOf(0, status.warmedCount)} (${maxOf(0, status.cacheHitCount)} cached, ${maxOf(0, status.failedCount)} failed)"
        is AssetPrefetchRunStatus.Cleared -> "Cache cleared"
    }

    fun formatPrefetchReportLabel(status: AssetPrefetchRunStatus): String = when (status) {
        AssetPrefetchRunStatus.NeverRun -> "Not run"
        is AssetPrefetchRunStatus.Running -> "Running (${maxOf(0, status.targetCount)} targets)"
        is AssetPrefetchRunStatus.Completed ->
            "Warmed ${maxOf(0, status.warmedCount)} (${maxOf(0, status.cacheHitCount)} cached, ${maxOf(0, status.failedCount)} failed) at ${formatIso8601(status.finishedAtEpochMs)}"
        is AssetPrefetchRunStatus.Cleared -> "Cleared at ${formatIso8601(status.atEpochMs)}"
    }

    /** Locale-independent byte formatter (`0 B`, `512 B`, `1.5 KB`, `16.0 MB`, `1.25 GB`). */
    fun formatByteCount(bytes: Long): String {
        val clamped = bytes.coerceAtLeast(0L)
        if (clamped < 1024L) {
            return "$clamped B"
        }
        val kib = clamped.toDouble() / 1024.0
        if (kib < 1024.0) {
            return String.format(Locale.US, "%.1f KB", kib)
        }
        val mib = kib / 1024.0
        if (mib < 1024.0) {
            return String.format(Locale.US, "%.1f MB", mib)
        }
        val gib = mib / 1024.0
        return String.format(Locale.US, "%.2f GB", gib)
    }

    /** Deterministic UTC ISO-8601 timestamp (`yyyy-MM-dd'T'HH:mm:ss'Z'`). */
    fun formatIso8601(epochMs: Long): String =
        isoFormatter.format(Instant.ofEpochMilli(epochMs))

    // ---- Private pattern detectors ----

    private const val HEX_DIGITS = "0123456789abcdef"

    private fun isExactlyPrefixHex(value: String): Boolean =
        value.length == TOKEN_PREFIX_HEX_LENGTH && value.all(::isHexChar)

    private fun isHexChar(ch: Char): Boolean =
        ch in '0'..'9' || ch in 'A'..'F' || ch in 'a'..'f'

    private fun isAsciiAlphaNum(ch: Char): Boolean =
        ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z'

    private fun isSecretTokenBodyChar(ch: Char): Boolean =
        isAsciiAlphaNum(ch) || ch == '-' || ch == '_'

    private fun containsBoundarySecretPrefix(lower: String): Boolean {
        for (prefix in boundarySecretPrefixesLower) {
            var searchFrom = 0
            while (searchFrom <= lower.length - prefix.length) {
                val idx = lower.indexOf(prefix, startIndex = searchFrom)
                if (idx < 0) break
                val boundaryBefore = idx == 0 || !isAsciiAlphaNum(lower[idx - 1])
                if (boundaryBefore) return true
                searchFrom = idx + 1
            }
        }
        return false
    }

    /**
     * Detects `sk-...` API keys (OpenAI / Anthropic / Stripe) strictly at token boundaries
     * with a realistic key suffix (`>= 8` token chars) so hostnames like `desk-host.local`
     * or `sk-box.local` are never falsely redacted.
     */
    private fun containsSkSecretToken(lower: String): Boolean {
        val needle = "sk-"
        if (lower.length < needle.length + 8) return false
        var searchFrom = 0
        while (searchFrom <= lower.length - needle.length) {
            val idx = lower.indexOf(needle, startIndex = searchFrom)
            if (idx < 0) break
            val boundaryBefore = idx == 0 || !isAsciiAlphaNum(lower[idx - 1])
            if (boundaryBefore) {
                var suffixLen = 0
                var cursor = idx + needle.length
                while (cursor < lower.length && isSecretTokenBodyChar(lower[cursor])) {
                    suffixLen += 1
                    cursor += 1
                }
                if (suffixLen >= 8) return true
            }
            searchFrom = idx + 1
        }
        return false
    }

    private fun containsLongHexRun(text: String, minLength: Int): Boolean {
        var run = 0
        for (ch in text) {
            if (isHexChar(ch)) {
                run += 1
                if (run >= minLength) return true
            } else {
                run = 0
            }
        }
        return false
    }

    private fun containsJwt(text: String): Boolean {
        val tokens = text.split(' ', '\t', '\n', '\r', '"', '\'', ';', ',')
        for (token in tokens) {
            if (!token.startsWith("eyJ")) continue
            val parts = token.split('.')
            if (parts.size == 3 && parts[0].length >= 8 && parts[1].length >= 8 && parts[2].length >= 8) {
                return true
            }
        }
        return false
    }

    private fun containsLongOpaqueToken(text: String, minLength: Int): Boolean {
        val tokens = text.split(' ', '\t', '\n', '\r', '"', '\'', ';', ',', '(', ')')
        for (token in tokens) {
            if (token.length < minLength) continue
            val lower = token.lowercase()
            if (lower.startsWith("http://") || lower.startsWith("https://")) continue
            var hasUpper = false
            var hasLower = false
            var hasDigit = false
            var allBase64Url = true
            for (ch in token) {
                when {
                    ch in 'A'..'Z' -> hasUpper = true
                    ch in 'a'..'z' -> hasLower = true
                    ch in '0'..'9' -> hasDigit = true
                    ch == '-' || ch == '_' || ch == '+' || ch == '/' || ch == '=' -> Unit
                    else -> {
                        allBase64Url = false
                        break
                    }
                }
            }
            if (allBase64Url && hasUpper && hasLower && hasDigit) {
                return true
            }
        }
        return false
    }
}
