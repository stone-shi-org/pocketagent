package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * PA-371: Pure Kotlin/JVM Android push primitives mirroring iOS `NativePush.swift` (PA-337).
 *
 * Security & privacy invariants:
 * - Alerts carry ONLY fixed generic titles/bodies and opaque routing metadata
 *   (`url`, `hostId`, `sessionId`, `approvalId`, `kind`, `serverId`) — never shell
 *   commands, diffs, prompts, session titles, branch names, or file paths.
 * - Lock-screen Allow and Deny actions strictly require device authentication
 *   (`authenticationRequired = true`, mapped to `NotificationCompat.Action.Builder.setAuthenticationRequired(true)`),
 *   and are attached ONLY when an opaque `approvalId` is present on an `APPROVAL` alert.
 * - Background approval submission strictly verifies opaque `serverId` / origin match against
 *   saved non-detaching servers and checks `AppLockPolicy` before sending any HTTP request.
 * - HTTP 404 is treated as already-resolved ONLY when server identity matched; HTTP 409
 *   (`question_requires_in_app_answer`) and 401/403 fall back to opening in-app.
 * - Never auto-approves anything; zero decision timeouts.
 */

@Serializable
enum class NativePushEnvironment(val wireValue: String) {
    @SerialName("sandbox")
    SANDBOX("sandbox"),

    @SerialName("production")
    PRODUCTION("production"),
}

enum class NativePushKind(
    val wireValue: String,
    val genericTitle: String,
    val genericBody: String,
    val channel: NotificationChannelSpec,
) {
    APPROVAL(
        wireValue = "approval",
        genericTitle = "Approval needed",
        genericBody = "Open PocketAgent to allow or deny.",
        channel = NotificationChannelSpec.APPROVALS,
    ),
    TURN_COMPLETE(
        wireValue = "turn-complete",
        genericTitle = "Turn complete",
        genericBody = "Your agent is ready for the next prompt.",
        channel = NotificationChannelSpec.SESSIONS,
    ),
    IDLE(
        wireValue = "idle",
        genericTitle = "Session idle",
        genericBody = "A session is waiting for your input.",
        channel = NotificationChannelSpec.SESSIONS,
    ),
    BUILD_FAILED(
        wireValue = "build-failed",
        genericTitle = "Build failed",
        genericBody = "A watched CI build failed.",
        channel = NotificationChannelSpec.CI_BUILDS,
    ),
    BUILD_PASSED(
        wireValue = "build-passed",
        genericTitle = "Build passed",
        genericBody = "A watched CI build passed.",
        channel = NotificationChannelSpec.CI_BUILDS,
    ),
    BROWSER_HELP(
        wireValue = "browser-help",
        genericTitle = "Browser help needed",
        genericBody = "A session needs your help in its browser.",
        channel = NotificationChannelSpec.APPROVALS,
    ),
    INFO(
        wireValue = "info",
        genericTitle = "PocketAgent",
        genericBody = "You have a new notification.",
        channel = NotificationChannelSpec.SESSIONS,
    );

    fun toLocalNotificationKind(): NativeNotificationKind = when (this) {
        APPROVAL, BROWSER_HELP -> NativeNotificationKind.APPROVAL
        TURN_COMPLETE -> NativeNotificationKind.TURN_COMPLETE
        IDLE -> NativeNotificationKind.IDLE
        BUILD_FAILED, BUILD_PASSED, INFO -> NativeNotificationKind.INFO
    }

    companion object {
        fun fromWire(value: String?): NativePushKind? {
            if (value == null) return null
            val trimmed = value.trim().lowercase()
            return entries.firstOrNull { it.wireValue == trimmed }
        }

        private fun hasTagPrefix(tag: String?, prefix: String): Boolean {
            if (tag.isNullOrEmpty()) return false
            return tag.startsWith(prefix) || tag.contains("-$prefix")
        }

        /**
         * Classifies an incoming push event into a closed [NativePushKind].
         * Reads `tag` and `title` ONLY to select a closed enum label — never copies characters.
         */
        fun classify(explicitKind: String?, tag: String?, title: String?): NativePushKind {
            fromWire(explicitKind)?.let { return it }
            val lowerTitle = title.orEmpty().lowercase()

            if (hasTagPrefix(tag, "approval-")) return APPROVAL
            if (hasTagPrefix(tag, "browser-help-")) return BROWSER_HELP
            if (hasTagPrefix(tag, "turn-complete-")) return TURN_COMPLETE
            if (hasTagPrefix(tag, "idle-")) return IDLE
            if (hasTagPrefix(tag, "ci-")) {
                return if (lowerTitle.contains("passed")) BUILD_PASSED else BUILD_FAILED
            }

            if (lowerTitle.contains("approval")) return APPROVAL
            if (lowerTitle.contains("browser")) return BROWSER_HELP
            if (lowerTitle.contains("turn complete")) return TURN_COMPLETE
            if (lowerTitle.contains("session idle") || lowerTitle.contains("idle")) return IDLE
            if (lowerTitle.contains("build failed")) return BUILD_FAILED
            if (lowerTitle.contains("build passed")) return BUILD_PASSED
            return INFO
        }
    }
}

enum class NotificationActionId(val wireValue: String) {
    ALLOW("allow"),
    DENY("deny"),
    OPEN("open"),
}

/**
 * Pure-JVM specification of an Android `NotificationCompat.Action`.
 *
 * `authenticationRequired = true` maps directly to
 * `NotificationCompat.Action.Builder.setAuthenticationRequired(true)` (API 31+).
 */
data class NotificationActionSpec(
    val id: NotificationActionId,
    val title: String,
    val authenticationRequired: Boolean,
    val opensActivity: Boolean,
)

/**
 * Canonical approval notification action specifications (Android API 31+ equivalent of iOS
 * `ApprovalCategorySpec` with `.authenticationRequired`).
 */
object ApprovalActionSpec {
    val ALLOW = NotificationActionSpec(
        id = NotificationActionId.ALLOW,
        title = "Allow",
        authenticationRequired = true,
        opensActivity = false,
    )
    val DENY = NotificationActionSpec(
        id = NotificationActionId.DENY,
        title = "Deny",
        authenticationRequired = true,
        opensActivity = false,
    )
    val OPEN = NotificationActionSpec(
        id = NotificationActionId.OPEN,
        title = "Open",
        authenticationRequired = false,
        opensActivity = true,
    )

    /**
     * Attaches authenticated `Allow` + `Deny` + `Open` ONLY for `APPROVAL` notifications
     * carrying a valid opaque `approvalId`. Approvals without an `approvalId` (e.g. local
     * `nativeBridge.notify` or `AskUserQuestion`) receive `Open` only.
     */
    fun actionsFor(kind: NativePushKind, approvalId: String?): List<NotificationActionSpec> {
        if (kind != NativePushKind.APPROVAL) return emptyList()
        return if (NativePushRoutingPayload.sanitizeOpaqueId(approvalId) != null) {
            listOf(ALLOW, DENY, OPEN)
        } else {
            listOf(OPEN)
        }
    }
}

/** Raw push alert decoded from `/api/push/events` SSE or an FCM/UnifiedPush `data` map. */
data class RawPushEvent(
    val title: String = "",
    val body: String = "",
    val url: String = "/",
    val tag: String? = null,
    val kind: String? = null,
    val approvalId: String? = null,
    val sessionId: String? = null,
    val hostId: String? = null,
    val watchId: String? = null,
    val serverId: String? = null,
)

/** Backend/Hub HTTP target for resolving an approval directly from a notification action. */
sealed class ApprovalDecisionTarget {
    abstract val approvalId: String
    abstract val hostId: String?
    abstract val expectsStreamingResponse: Boolean

    abstract fun endpointPath(): String
    abstract fun requestBodyJson(allow: Boolean): String

    data class Session(
        val sessionId: String,
        override val approvalId: String,
        override val hostId: String? = null,
    ) : ApprovalDecisionTarget() {
        override val expectsStreamingResponse: Boolean = false

        override fun endpointPath(): String {
            val prefix = hostId?.let { "/h/${encodeSegment(it)}" }.orEmpty()
            return "$prefix/api/sessions/${encodeSegment(sessionId)}/permissions/${encodeSegment(approvalId)}"
        }

        override fun requestBodyJson(allow: Boolean): String =
            if (allow) """{"decision":"allow"}""" else """{"decision":"deny"}"""
    }

    data class Planner(
        val chatId: String,
        override val approvalId: String,
        override val hostId: String? = null,
    ) : ApprovalDecisionTarget() {
        override val expectsStreamingResponse: Boolean = true

        override fun endpointPath(): String {
            val prefix = hostId?.let { "/h/${encodeSegment(it)}" }.orEmpty()
            return "$prefix/api/planner/chats/${encodeSegment(chatId)}/approvals/${encodeSegment(approvalId)}"
        }

        override fun requestBodyJson(allow: Boolean): String =
            if (allow) """{"decision":"allow_once"}""" else """{"decision":"deny"}"""
    }

    companion object {
        private fun encodeSegment(value: String): String =
            URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
    }
}

/** Opaque, validated routing metadata carried inside Android notification extras. */
data class NativePushRoutingPayload(
    val url: String?,
    val origin: Origin? = null,
    val tag: String? = null,
    val kind: NativePushKind = NativePushKind.INFO,
    val serverId: String? = null,
    val hostId: String? = null,
    val sessionId: String? = null,
    val approvalId: String? = null,
    val rawKindHint: String? = null,
) {
    /**
     * True when a notification specifically targets the native Attention & Triage Inbox
     * (e.g. `pocketagent://inbox`, `pocketagent://attention`, `#/inbox`, `/#/inbox`, or
     * raw kind `inbox` / `digest`) (PA-384 / PA-357).
     */
    val requestsAttentionInbox: Boolean
        get() {
            val lowerUrl = url?.trim()?.lowercase()
            if (lowerUrl != null) {
                if (lowerUrl.startsWith("pocketagent://inbox") ||
                    lowerUrl.startsWith("pocketagent://attention") ||
                    lowerUrl == "#/inbox" ||
                    lowerUrl == "/#/inbox"
                ) {
                    return true
                }
            }
            val hint = rawKindHint?.trim()?.lowercase()
            return hint == "inbox" || hint == "digest"
        }
    /** Resolves a canonical `#/...` hash route strictly constrained to safe PocketAgent shapes. */
    fun resolveHashRoute(allowedOrigin: Origin? = null): String? {
        val guardOrigin = allowedOrigin ?: origin
        val baseHash = if (!url.isNullOrBlank()) {
            sanitizePushHashRoute(url, allowedOrigin = guardOrigin) ?: return null
        } else {
            null
        }

        if (baseHash != null && baseHash != "#/") {
            if (hostId != null && DeepLinkRouter.extractHostId(baseHash) == null && !DeepLinkRouter.isHubGlobalHash(baseHash)) {
                return "#/h/${encodeSegment(hostId)}${baseHash.drop(1)}"
            }
            return baseHash
        }

        if (sessionId != null) {
            val suffix = "/s/${encodeSegment(sessionId)}"
            return if (hostId != null) "#/h/${encodeSegment(hostId)}$suffix" else "#$suffix"
        }

        if (hostId != null && baseHash == "#/") {
            return "#/h/${encodeSegment(hostId)}"
        }

        return baseHash ?: "#/"
    }

    /**
     * Resolves a concrete binary Allow/Deny HTTP endpoint ONLY when `kind == APPROVAL`
     * and a valid opaque `approvalId` + session/planner target exist. Never returns a target
     * for browser handoffs or non-approval alerts.
     */
    fun resolveApprovalTarget(hashRoute: String? = null): ApprovalDecisionTarget? {
        if (kind != NativePushKind.APPROVAL) return null
        val safeApprovalId = sanitizeOpaqueId(approvalId) ?: return null
        val route = hashRoute ?: resolveHashRoute()
        val effectiveHostId = route?.let { DeepLinkRouter.extractHostId(it) } ?: sanitizeOpaqueId(hostId)

        if (route != null) {
            val stripped = stripHostPrefix(route)
            when {
                stripped.startsWith("#/planner/") -> {
                    val rawId = stripped.removePrefix("#/planner/").takeWhile { it != '/' && it != '?' }
                    val chatId = decodeOpaqueId(rawId)
                    if (chatId != null) {
                        return ApprovalDecisionTarget.Planner(
                            chatId = chatId,
                            approvalId = safeApprovalId,
                            hostId = effectiveHostId,
                        )
                    }
                }

                stripped.startsWith("#/s/") -> {
                    val rawId = stripped.removePrefix("#/s/").takeWhile { it != '/' && it != '?' }
                    val sid = decodeOpaqueId(rawId)
                    if (sid != null) {
                        return ApprovalDecisionTarget.Session(
                            sessionId = sid,
                            approvalId = safeApprovalId,
                            hostId = effectiveHostId,
                        )
                    }
                }

                stripped.startsWith("#/browser/") -> return null
            }
        }

        val fallbackSessionId = sanitizeOpaqueId(sessionId) ?: return null
        return ApprovalDecisionTarget.Session(
            sessionId = fallbackSessionId,
            approvalId = safeApprovalId,
            hostId = effectiveHostId,
        )
    }

    companion object {
        private val opaqueIdRegex = Regex("^[A-Za-z0-9._:-]{1,128}$")
        private val safePushUrlRegex =
            Regex("^/(?:#/(?:(?:h/[A-Za-z0-9._~%-]+)(?:/(?:(?:s|planner|browser)/[A-Za-z0-9._~%-]+|agents|hub/agents|inbox))?/?|(?:s|planner|browser)/[A-Za-z0-9._~%-]+|agents|hub/agents|inbox)?)?$")
        private val safeTagRegex = Regex("^[A-Za-z0-9._:-]{1,128}$")

        fun sanitizeOpaqueId(raw: String?): String? {
            if (raw == null) return null
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed == "." || trimmed == "..") return null
            return if (opaqueIdRegex.matches(trimmed)) trimmed else null
        }

        fun sanitizeTag(raw: String?): String? {
            if (raw == null) return null
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return null
            return if (safeTagRegex.matches(trimmed)) trimmed else null
        }

        /**
         * Restricts push alert URLs strictly to known opaque PocketAgent hash routes
         * (no query strings, no traversal, no note/file paths, no cross-origin URLs).
         */
        fun sanitizePushHashRoute(raw: String, allowedOrigin: Origin? = null): String? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed.length > 512) return null
            val candidate = if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
                val uri = try {
                    URI(trimmed)
                } catch (_: Exception) {
                    return null
                }
                val origin = Origin.fromUri(uri) ?: return null
                if (allowedOrigin != null && origin != allowedOrigin) return null
                val frag = uri.rawFragment
                if (frag.isNullOrEmpty()) "/" else "/#$frag"
            } else if (trimmed.startsWith("#/")) {
                "/$trimmed"
            } else {
                trimmed
            }

            if (!safePushUrlRegex.matches(candidate)) return null
            val lower = candidate.lowercase()
            if (lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c")) return null
            if (candidate.split('/').any { it == "." || it == ".." }) return null
            return if (candidate == "/") "#/" else candidate.removePrefix("/")
        }

        private fun decodeOpaqueId(raw: String): String? {
            val decoded = try {
                URLDecoder.decode(raw, Charsets.UTF_8.name())
            } catch (_: Exception) {
                raw
            }
            return sanitizeOpaqueId(decoded)
        }

        private fun stripHostPrefix(hash: String): String {
            if (!hash.startsWith("#/h/")) return hash
            val after = hash.drop(4)
            val slash = after.indexOf('/')
            return if (slash >= 0) "#${after.substring(slash)}" else "#/"
        }

        private fun encodeSegment(value: String): String =
            URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
    }
}

/**
 * Strictly generic, privacy-sanitized push notification ready to post via `NotificationCompat`.
 *
 * Guaranteed to never contain raw commands, diffs, prompts, session titles, branch names,
 * or file paths.
 */
data class SanitizedPushNotification(
    val channel: NotificationChannelSpec,
    val title: String,
    val body: String,
    val hashRoute: String,
    val originSerialized: String,
    val routing: NativePushRoutingPayload,
    val actions: List<NotificationActionSpec>,
    val notificationId: Int,
    val isHighPriority: Boolean,
)

object NativePushSanitizer {
    /**
     * Converts a raw push event from `/api/push/events` or FCM/UnifiedPush into a strictly
     * generic [SanitizedPushNotification].
     *
     * `event.title` and `event.body` are NEVER copied into the returned notification.
     */
    fun buildNotification(
        event: RawPushEvent,
        serverOrigin: Origin,
        serverId: String? = null,
    ): SanitizedPushNotification {
        val kind = NativePushKind.classify(event.kind, event.tag, event.title)
        val lowerRawUrl = event.url.trim().lowercase()
        val rawKindLower = event.kind?.trim()?.lowercase()
        val isInboxNotification = lowerRawUrl.startsWith("pocketagent://inbox") ||
            lowerRawUrl.startsWith("pocketagent://attention") ||
            lowerRawUrl == "#/inbox" ||
            lowerRawUrl == "/#/inbox" ||
            rawKindLower == "inbox" ||
            rawKindLower == "digest"
        val safeHashRoute = if (isInboxNotification) {
            "#/inbox"
        } else {
            NativePushRoutingPayload.sanitizePushHashRoute(event.url, allowedOrigin = serverOrigin) ?: "#/"
        }
        val routeHostId = DeepLinkRouter.extractHostId(safeHashRoute)
        val routeSessionId = extractSessionOrPlannerId(safeHashRoute)
        val effectiveHostId = NativePushRoutingPayload.sanitizeOpaqueId(event.hostId) ?: routeHostId
        val effectiveSessionId = NativePushRoutingPayload.sanitizeOpaqueId(event.sessionId) ?: routeSessionId
        val effectiveServerId = NativePushRoutingPayload.sanitizeOpaqueId(event.serverId)
            ?: NativePushRoutingPayload.sanitizeOpaqueId(serverId)
        val effectiveApprovalId = if (kind == NativePushKind.APPROVAL) {
            NativePushRoutingPayload.sanitizeOpaqueId(event.approvalId)
        } else {
            null
        }
        val safeTag = NativePushRoutingPayload.sanitizeTag(event.tag)

        val routing = NativePushRoutingPayload(
            url = safeHashRoute,
            origin = serverOrigin,
            tag = safeTag,
            kind = kind,
            serverId = effectiveServerId,
            hostId = effectiveHostId,
            sessionId = effectiveSessionId,
            approvalId = effectiveApprovalId,
            rawKindHint = rawKindLower?.takeIf { it == "inbox" || it == "digest" },
        )

        val finalHashRoute = routing.resolveHashRoute(allowedOrigin = serverOrigin) ?: "#/"
        val actionableApprovalId = if (routing.resolveApprovalTarget(finalHashRoute) != null) {
            effectiveApprovalId
        } else {
            null
        }
        val actions = ApprovalActionSpec.actionsFor(kind, actionableApprovalId)

        val stableKey = if (kind == NativePushKind.APPROVAL && actionableApprovalId != null) {
            // Key actionable approvals by (server, approvalId) so SSE replays, delayed timers,
            // and FCM/UnifiedPush deliveries for the same approval deduplicate into one alert.
            "${effectiveServerId ?: serverOrigin.serialized}:approval:$actionableApprovalId"
        } else {
            safeTag ?: buildString {
                append(effectiveServerId ?: serverOrigin.serialized)
                append(':')
                append(kind.wireValue)
                append(':')
                append(finalHashRoute)
            }
        }
        val notificationId = stableNotificationId(stableKey)

        return SanitizedPushNotification(
            channel = kind.channel,
            title = kind.genericTitle,
            body = kind.genericBody,
            hashRoute = finalHashRoute,
            originSerialized = serverOrigin.serialized,
            routing = routing,
            actions = actions,
            notificationId = notificationId,
            isHighPriority = kind == NativePushKind.APPROVAL || kind == NativePushKind.BROWSER_HELP,
        )
    }

    fun stableNotificationId(key: String): Int {
        val positive = key.hashCode() and 0x7fffffff
        // Reserve 1..99 for ForegroundService & system notifications.
        return if (positive < 100) positive + 1000 else positive
    }

    private fun extractSessionOrPlannerId(hashRoute: String): String? {
        val stripped = if (hashRoute.startsWith("#/h/")) {
            val after = hashRoute.drop(4)
            val slash = after.indexOf('/')
            if (slash >= 0) "#${after.substring(slash)}" else "#/"
        } else {
            hashRoute
        }
        val raw = when {
            stripped.startsWith("#/s/") -> stripped.removePrefix("#/s/").takeWhile { it != '/' && it != '?' }
            stripped.startsWith("#/planner/") -> stripped.removePrefix("#/planner/").takeWhile { it != '/' && it != '?' }
            else -> return null
        }
        val decoded = try {
            URLDecoder.decode(raw, Charsets.UTF_8.name())
        } catch (_: Exception) {
            raw
        }
        return NativePushRoutingPayload.sanitizeOpaqueId(decoded)
    }
}

/** Filters Chromium `CookieManager` cookie strings strictly to PocketAgent session cookies. */
object PushCookieFilter {
    val SESSION_COOKIE_NAMES: Set<String> = setOf("pocketagent_sid", "pocketagent_hub_sid")

    fun extractSessionCookieHeader(rawCookieHeader: String?): String? {
        if (rawCookieHeader.isNullOrBlank()) return null
        val matched = rawCookieHeader.split(';')
            .map { it.trim() }
            .filter { pair ->
                val eq = pair.indexOf('=')
                if (eq <= 0) return@filter false
                val name = pair.substring(0, eq).trim()
                val value = pair.substring(eq + 1).trim()
                name in SESSION_COOKIE_NAMES && value.isNotEmpty()
            }
        return if (matched.isEmpty()) null else matched.joinToString("; ")
    }
}

/** Queued native push unregister request persisted until acknowledged or expired. */
@Serializable
data class PendingNativePushUnregister(
    val serverUrlString: String,
    val deviceToken: String,
    val enqueuedAtEpochMs: Long,
) {
    val dedupeKey: String
        get() = "$serverUrlString|$deviceToken"
}

/**
 * Persisted Android native push registration state (encrypted via Tink AEAD in `noBackupFilesDir`,
 * never stored in plain `SharedPreferences` or cloud backups).
 */
@Serializable
enum class RemotePushProvider(val wireValue: String) {
    @SerialName("none")
    NONE("none"),

    @SerialName("unified_push")
    UNIFIED_PUSH("unified_push"),

    @SerialName("fcm")
    FCM("fcm"),
}

@Serializable
data class NativePushRegistrationState(
    val backgroundLiveConnectionEnabled: Boolean = false,
    val unifiedPushEnabled: Boolean = false,
    val unifiedPushDistributor: String? = null,
    val fcmEnabled: Boolean = false,
    val activeRemoteProvider: RemotePushProvider = RemotePushProvider.NONE,
    val registeredServerUrl: String? = null,
    val registeredDeviceToken: String? = null,
    val registeredRelayUrl: String? = null,
    val registrationConfirmed: Boolean = false,
    val lastRegisteredAtEpochMs: Long? = null,
    val serverIdsByUrl: Map<String, String> = emptyMap(),
    val pendingUnregisters: List<PendingNativePushUnregister> = emptyList(),
) {
    fun serverIdFor(serverUrl: String): String? = serverIdsByUrl[normalizeUrl(serverUrl)]

    fun pendingUnregisterUrls(): Set<String> = pendingUnregisters.mapTo(LinkedHashSet()) { it.serverUrlString }

    fun withBackgroundLiveConnection(enabled: Boolean): NativePushRegistrationState =
        copy(backgroundLiveConnectionEnabled = enabled)

    fun withUnifiedPushPreference(
        enabled: Boolean,
        distributor: String? = unifiedPushDistributor,
    ): NativePushRegistrationState = copy(
        unifiedPushEnabled = enabled,
        unifiedPushDistributor = distributor?.trim()?.ifEmpty { null },
        fcmEnabled = if (enabled) false else fcmEnabled,
        activeRemoteProvider = when {
            enabled -> RemotePushProvider.UNIFIED_PUSH
            activeRemoteProvider == RemotePushProvider.UNIFIED_PUSH -> RemotePushProvider.NONE
            else -> activeRemoteProvider
        },
    )

    fun withFcmPreference(enabled: Boolean): NativePushRegistrationState = copy(
        fcmEnabled = enabled,
        unifiedPushEnabled = if (enabled) false else unifiedPushEnabled,
        activeRemoteProvider = when {
            enabled -> RemotePushProvider.FCM
            activeRemoteProvider == RemotePushProvider.FCM -> RemotePushProvider.NONE
            else -> activeRemoteProvider
        },
    )

    fun withServerId(serverId: String, serverUrl: String): NativePushRegistrationState {
        val valid = NativePushRoutingPayload.sanitizeOpaqueId(serverId) ?: return this
        val normalized = normalizeUrl(serverUrl)
        return copy(serverIdsByUrl = serverIdsByUrl + (normalized to valid))
    }

    fun withRegistration(
        serverUrl: String,
        deviceToken: String,
        relayUrl: String? = null,
        serverId: String? = null,
        provider: RemotePushProvider = if (!relayUrl.isNullOrBlank()) RemotePushProvider.UNIFIED_PUSH else activeRemoteProvider,
        confirmed: Boolean = true,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): NativePushRegistrationState {
        val normalized = normalizeUrl(serverUrl)
        val trimmedToken = deviceToken.trim()
        val nextIds = if (serverId != null) {
            val valid = NativePushRoutingPayload.sanitizeOpaqueId(serverId)
            if (valid != null) serverIdsByUrl + (normalized to valid) else serverIdsByUrl
        } else {
            serverIdsByUrl
        }
        val nextPending = pendingUnregisters.filterNot {
            it.serverUrlString == normalized && it.deviceToken == trimmedToken
        }
        return copy(
            activeRemoteProvider = provider,
            registeredServerUrl = normalized,
            registeredDeviceToken = trimmedToken,
            registeredRelayUrl = relayUrl?.trim()?.ifEmpty { null },
            registrationConfirmed = confirmed,
            lastRegisteredAtEpochMs = if (confirmed) nowEpochMs else null,
            serverIdsByUrl = nextIds,
            pendingUnregisters = nextPending,
        )
    }

    fun withRegistrationUnconfirmed(serverUrl: String): NativePushRegistrationState {
        val normalized = normalizeUrl(serverUrl)
        if (registeredServerUrl != normalized) return this
        return copy(
            registrationConfirmed = false,
            lastRegisteredAtEpochMs = null,
        )
    }

    fun withEnqueuedUnregister(
        serverUrl: String,
        deviceToken: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): NativePushRegistrationState {
        val normalized = normalizeUrl(serverUrl)
        val trimmedToken = deviceToken.trim()
        val clearCurrent = registeredServerUrl == normalized &&
            (registeredDeviceToken == null || registeredDeviceToken == trimmedToken)
        val entry = PendingNativePushUnregister(
            serverUrlString = normalized,
            deviceToken = trimmedToken,
            enqueuedAtEpochMs = nowEpochMs,
        )
        val updatedPending = if (isValidAndroidDeviceToken(trimmedToken) && pendingUnregisters.none { it.dedupeKey == entry.dedupeKey }) {
            (pendingUnregisters + entry).takeLast(MAX_PENDING_UNREGISTERS)
        } else {
            pendingUnregisters
        }
        return copy(
            registeredServerUrl = if (clearCurrent) null else registeredServerUrl,
            registeredDeviceToken = if (clearCurrent) null else registeredDeviceToken,
            registeredRelayUrl = if (clearCurrent) null else registeredRelayUrl,
            registrationConfirmed = if (clearCurrent) false else registrationConfirmed,
            lastRegisteredAtEpochMs = if (clearCurrent) null else lastRegisteredAtEpochMs,
            pendingUnregisters = updatedPending,
        )
    }

    fun withUnregisterCompleted(
        serverUrl: String,
        deviceToken: String,
        pruneServerIdIfUnused: Boolean = false,
    ): NativePushRegistrationState {
        val normalized = normalizeUrl(serverUrl)
        val trimmedToken = deviceToken.trim()
        val nextPending = pendingUnregisters.filterNot {
            it.serverUrlString == normalized && it.deviceToken == trimmedToken
        }
        val nextIds = if (
            pruneServerIdIfUnused &&
            registeredServerUrl != normalized &&
            nextPending.none { it.serverUrlString == normalized }
        ) {
            serverIdsByUrl - normalized
        } else {
            serverIdsByUrl
        }
        return copy(
            serverIdsByUrl = nextIds,
            pendingUnregisters = nextPending,
        )
    }

    fun withoutServerId(serverUrl: String): NativePushRegistrationState {
        val normalized = normalizeUrl(serverUrl)
        return copy(serverIdsByUrl = serverIdsByUrl - normalized)
    }

    fun prunedExpiredUnregisters(nowEpochMs: Long = System.currentTimeMillis()): NativePushRegistrationState =
        copy(
            pendingUnregisters = pendingUnregisters.filter {
                nowEpochMs - it.enqueuedAtEpochMs <= MAX_PENDING_AGE_MS
            },
        )

    companion object {
        const val MAX_PENDING_UNREGISTERS: Int = 32
        const val MAX_PENDING_AGE_MS: Long = 7L * 24L * 60L * 60L * 1000L
        private val androidTokenRegex = Regex("^[A-Za-z0-9_.:-]{16,512}$")

        fun isValidAndroidDeviceToken(token: String): Boolean {
            val trimmed = token.trim()
            return trimmed != "." && trimmed != ".." && androidTokenRegex.matches(trimmed)
        }

        fun shouldDropPendingUnregister(httpStatus: Int): Boolean =
            httpStatus in 200..299 || httpStatus == 401 || httpStatus == 403 || httpStatus == 404

        private fun normalizeUrl(raw: String): String = try {
            ServerURLNormalizer.normalize(raw)
        } catch (_: ServerURLValidationError) {
            raw
        }
    }
}

/** Persistence seam for encrypted [NativePushRegistrationState] storage. */
interface NativePushStatePersistence {
    fun load(): ByteArray?
    fun save(data: ByteArray)
}

class InMemoryNativePushStatePersistence(initialData: ByteArray? = null) : NativePushStatePersistence {
    private val lock = Any()
    private var storage: ByteArray? = initialData?.copyOf()

    override fun load(): ByteArray? = synchronized(lock) { storage?.copyOf() }

    override fun save(data: ByteArray) {
        synchronized(lock) {
            storage = data.copyOf()
        }
    }
}

/** Result of matching a notification payload against saved non-detaching servers. */
sealed class ApprovalServerMatchResult {
    data class Matched(val profile: ServerProfile, val verifiedIdentity: Boolean) : ApprovalServerMatchResult()
    data class Mismatched(val suggestedProfile: ServerProfile?) : ApprovalServerMatchResult()
    data class Unverified(val suggestedProfile: ServerProfile?) : ApprovalServerMatchResult()
}

/**
 * Strictly binds lock-screen approval actions to the originating non-detaching server.
 *
 * Prevents a stale push from Server A (after switching A -> B, deleting A, or while A's
 * unregister is pending) from being submitted to Server B and falsely dismissed on B's 404.
 */
object NativePushServerMatcher {
    fun resolve(
        profiles: List<ServerProfile>,
        activeProfile: ServerProfile?,
        serverIdsByUrl: Map<String, String>,
        detachingServerUrls: Set<String> = emptySet(),
        payloadServerId: String?,
        expectedOrigin: Origin?,
    ): ApprovalServerMatchResult {
        val normalizedMap = LinkedHashMap<String, String>(serverIdsByUrl.size)
        for ((k, v) in serverIdsByUrl) {
            normalizedMap[normalizeUrl(k)] = v
        }
        val normalizedDetaching = detachingServerUrls.mapTo(LinkedHashSet()) { normalizeUrl(it) }
        val safePayloadServerId = NativePushRoutingPayload.sanitizeOpaqueId(payloadServerId)

        if (expectedOrigin != null) {
            val profile = profiles.firstOrNull { it.origin == expectedOrigin }
                ?: return ApprovalServerMatchResult.Mismatched(suggestedProfile = null)
            if (safePayloadServerId != null) {
                val stored = normalizedMap[profile.urlString]
                    ?: return ApprovalServerMatchResult.Unverified(suggestedProfile = profile)
                if (stored != safePayloadServerId) {
                    return ApprovalServerMatchResult.Mismatched(suggestedProfile = null)
                }
            }
            if (profile.urlString in normalizedDetaching) {
                return ApprovalServerMatchResult.Mismatched(suggestedProfile = profile)
            }
            val verifiedIdentity = if (safePayloadServerId != null) {
                true
            } else {
                // Origin matched a saved non-detaching server, and if no serverId was attached
                // only treat identity as verified when we have explicitly matched the saved origin.
                true
            }
            return ApprovalServerMatchResult.Matched(profile = profile, verifiedIdentity = verifiedIdentity)
        }

        if (safePayloadServerId == null) {
            return ApprovalServerMatchResult.Unverified(suggestedProfile = activeProfile)
        }

        val matches = profiles.filter { normalizedMap[it.urlString] == safePayloadServerId }
        if (matches.isEmpty()) {
            return ApprovalServerMatchResult.Mismatched(suggestedProfile = null)
        }

        val chosen = if (activeProfile != null && matches.any { it.id == activeProfile.id }) {
            activeProfile
        } else {
            matches.first()
        }

        if (chosen.urlString in normalizedDetaching) {
            return ApprovalServerMatchResult.Mismatched(suggestedProfile = chosen)
        }
        return ApprovalServerMatchResult.Matched(profile = chosen, verifiedIdentity = true)
    }

    fun profileForServerId(
        serverId: String?,
        profiles: List<ServerProfile>,
        activeProfile: ServerProfile?,
        serverIdsByUrl: Map<String, String>,
    ): ServerProfile? {
        val safeId = NativePushRoutingPayload.sanitizeOpaqueId(serverId) ?: return null
        val normalizedMap = serverIdsByUrl.entries.associate { (k, v) -> normalizeUrl(k) to v }
        val matches = profiles.filter { normalizedMap[it.urlString] == safeId }
        if (activeProfile != null && matches.any { it.id == activeProfile.id }) {
            return activeProfile
        }
        return matches.firstOrNull()
    }

    private fun normalizeUrl(raw: String): String = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        raw
    }
}

/** Result of attempting to resolve a pending approval from a notification action. */
enum class ApprovalActionOutcome {
    RESOLVED,
    ALREADY_RESOLVED,
    NEEDS_REAUTH,
    REQUIRES_IN_APP,
    APP_LOCKED,
    SERVER_MISMATCH,
    UNVERIFIED_SERVER,
    NOT_FOUND_UNVERIFIED,
    INVALID_TARGET,
    FAILED;

    /** Only dismiss the approval notification when the verified originating server confirmed resolution. */
    val shouldDismissDeliveredNotification: Boolean
        get() = this == RESOLVED || this == ALREADY_RESOLVED

    /** Open in-app or post a generic open-only fallback notice whenever resolution was not confirmed. */
    val shouldFallbackToInApp: Boolean
        get() = !shouldDismissDeliveredNotification

    fun fallbackNoticeCopy(): Pair<String, String> = when (this) {
        NEEDS_REAUTH -> "Sign in required" to "Open PocketAgent to finish responding to the approval."
        REQUIRES_IN_APP -> "Open PocketAgent" to "This prompt must be answered inside PocketAgent."
        APP_LOCKED -> "Unlock PocketAgent" to "Open and unlock PocketAgent to respond to the approval."
        SERVER_MISMATCH -> "Different server" to "This approval belongs to another server. Open PocketAgent to respond."
        UNVERIFIED_SERVER -> "Open PocketAgent" to "Could not verify which server sent this approval. Open PocketAgent to confirm."
        NOT_FOUND_UNVERIFIED -> "Approval not confirmed" to "Could not confirm the approval status. Open PocketAgent to check."
        INVALID_TARGET, FAILED, RESOLVED, ALREADY_RESOLVED ->
            "Open PocketAgent" to "Could not send your decision. Open PocketAgent to respond."
    }

    companion object {
        /**
         * Maps HTTP status to [ApprovalActionOutcome].
         *
         * HTTP 404 is treated as [ALREADY_RESOLVED] ONLY when [verifiedServerIdentity] is true.
         * HTTP 409 (`question_requires_in_app_answer`) and 401/403 always fall back to in-app review.
         */
        fun fromHttpStatus(
            statusCode: Int,
            verifiedServerIdentity: Boolean,
        ): ApprovalActionOutcome = when (statusCode) {
            in 200..299 -> RESOLVED
            401, 403 -> NEEDS_REAUTH
            404 -> if (verifiedServerIdentity) ALREADY_RESOLVED else NOT_FOUND_UNVERIFIED
            409 -> REQUIRES_IN_APP
            else -> FAILED
        }
    }
}

data class ApprovalActionResult(
    val outcome: ApprovalActionOutcome,
    val targetOrigin: Origin? = null,
    val resolvedHashRoute: String? = null,
)

/** Builds same-origin native push HTTP requests (register, unregister, status, approval decisions). */
object NativePushRequestBuilder {
    const val REGISTER_PATH: String = "/api/push/native/register"
    const val UNREGISTER_PATH: String = "/api/push/native/unregister"
    const val STATUS_PATH: String = "/api/push/status"
    const val EVENTS_PATH: String = "/api/push/events"

    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class AndroidRegisterBody(
        val platform: String,
        val deviceToken: String,
        val environment: String,
        val bundleId: String,
        val relayUrl: String? = null,
    )

    @Serializable
    private data class AndroidUnregisterBody(
        val platform: String,
        val deviceToken: String,
    )

    fun registerRequest(
        baseUrlString: String,
        deviceToken: String,
        environment: NativePushEnvironment,
        bundleId: String = "com.shifamily.pocketagent",
        relayUrl: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(base) ?: return null
        val body = json.encodeToString(
            AndroidRegisterBody(
                platform = "android",
                deviceToken = deviceToken.trim(),
                environment = environment.wireValue,
                bundleId = bundleId,
                relayUrl = relayUrl?.trim()?.ifEmpty { null },
            ),
        )
        return HttpRequest(
            url = "$base$REGISTER_PATH",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun unregisterRequest(
        baseUrlString: String,
        deviceToken: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(base) ?: return null
        val body = json.encodeToString(
            AndroidUnregisterBody(
                platform = "android",
                deviceToken = deviceToken.trim(),
            ),
        )
        return HttpRequest(
            url = "$base$UNREGISTER_PATH",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun statusRequest(baseUrlString: String, cookieHeader: String): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        return HttpRequest(
            url = "$base$STATUS_PATH",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun approvalDecisionRequest(
        baseUrlString: String,
        target: ApprovalDecisionTarget,
        allow: Boolean,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(base) ?: return null
        val endpoint = target.endpointPath()
        return HttpRequest(
            url = "$base$endpoint",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
                "Accept" to if (target.expectsStreamingResponse) "text/event-stream, application/json" else "application/json",
            ),
            body = target.requestBodyJson(allow).toByteArray(Charsets.UTF_8),
        )
    }

    fun parseServerIdFromStatusJson(rawJson: String): String? = try {
        val root = Json.parseToJsonElement(rawJson).jsonObject
        val nativeObj = root["native"] as? JsonObject ?: return null
        val rawId = (nativeObj["serverId"] as? JsonPrimitive)?.contentOrNull
        NativePushRoutingPayload.sanitizeOpaqueId(rawId)
    } catch (_: Exception) {
        null
    }

    private fun normalizedBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

/**
 * Pure-JVM executor for lock-screen / notification Allow and Deny actions.
 *
 * Shared directly between `:app`'s `ApprovalActionReceiver` / `NativePushCoordinator`
 * and `:core:test` so every invariant (App Lock refusal, server identity matching,
 * detaching server exclusion, 404 verified vs unverified, 409 `question_requires_in_app_answer`,
 * 401/403 re-auth, cross-origin redirect refusal, never-auto-approve) is exhaustively tested.
 */
class ApprovalActionExecutor(
    private val transport: HttpTransport,
) {
    suspend fun execute(
        allow: Boolean,
        payload: NativePushRoutingPayload,
        profiles: List<ServerProfile>,
        activeProfile: ServerProfile?,
        serverIdsByUrl: Map<String, String>,
        detachingServerUrls: Set<String>,
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
        cookieHeaderProvider: (Origin) -> String?,
    ): ApprovalActionResult {
        val hashRoute = payload.resolveHashRoute(allowedOrigin = payload.origin)
        val target = payload.resolveApprovalTarget(hashRoute)

        if (AppLockPolicy.evaluateBackgroundApprovalAction(isAppLockEnabled, isAppLocked) != AppLockAction.ALLOW) {
            val suggestedOrigin = payload.origin
                ?: NativePushServerMatcher.profileForServerId(
                    serverId = payload.serverId,
                    profiles = profiles,
                    activeProfile = activeProfile,
                    serverIdsByUrl = serverIdsByUrl,
                )?.origin
            return ApprovalActionResult(
                outcome = ApprovalActionOutcome.APP_LOCKED,
                targetOrigin = suggestedOrigin,
                resolvedHashRoute = hashRoute,
            )
        }

        if (target == null) {
            return ApprovalActionResult(
                outcome = ApprovalActionOutcome.INVALID_TARGET,
                targetOrigin = payload.origin,
                resolvedHashRoute = hashRoute,
            )
        }

        val match = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = activeProfile,
            serverIdsByUrl = serverIdsByUrl,
            detachingServerUrls = detachingServerUrls,
            payloadServerId = payload.serverId,
            expectedOrigin = payload.origin,
        )

        val matchedProfile: ServerProfile
        val verifiedIdentity: Boolean
        when (match) {
            is ApprovalServerMatchResult.Matched -> {
                matchedProfile = match.profile
                verifiedIdentity = match.verifiedIdentity
            }

            is ApprovalServerMatchResult.Mismatched -> {
                return ApprovalActionResult(
                    outcome = ApprovalActionOutcome.SERVER_MISMATCH,
                    targetOrigin = match.suggestedProfile?.origin,
                    resolvedHashRoute = hashRoute,
                )
            }

            is ApprovalServerMatchResult.Unverified -> {
                return ApprovalActionResult(
                    outcome = ApprovalActionOutcome.UNVERIFIED_SERVER,
                    targetOrigin = match.suggestedProfile?.origin,
                    resolvedHashRoute = hashRoute,
                )
            }
        }

        val origin = matchedProfile.origin ?: return ApprovalActionResult(
            outcome = ApprovalActionOutcome.FAILED,
            targetOrigin = null,
            resolvedHashRoute = hashRoute,
        )

        val sessionCookies = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return ApprovalActionResult(
                outcome = ApprovalActionOutcome.NEEDS_REAUTH,
                targetOrigin = origin,
                resolvedHashRoute = hashRoute,
            )

        val request = NativePushRequestBuilder.approvalDecisionRequest(
            baseUrlString = matchedProfile.urlString,
            target = target,
            allow = allow,
            cookieHeader = sessionCookies,
        ) ?: return ApprovalActionResult(
            outcome = ApprovalActionOutcome.FAILED,
            targetOrigin = origin,
            resolvedHashRoute = hashRoute,
        )

        return try {
            val response = transport.execute(request)
            val outcome = ApprovalActionOutcome.fromHttpStatus(
                statusCode = response.statusCode,
                verifiedServerIdentity = verifiedIdentity,
            )
            ApprovalActionResult(
                outcome = outcome,
                targetOrigin = origin,
                resolvedHashRoute = hashRoute,
            )
        } catch (_: SameOriginRedirectException) {
            ApprovalActionResult(
                outcome = ApprovalActionOutcome.FAILED,
                targetOrigin = origin,
                resolvedHashRoute = hashRoute,
            )
        } catch (_: Exception) {
            ApprovalActionResult(
                outcome = ApprovalActionOutcome.FAILED,
                targetOrigin = origin,
                resolvedHashRoute = hashRoute,
            )
        }
    }
}

// ---- Zero-cloud Foreground SSE parser & live status state -------------------

enum class LiveActivityKind(val wireValue: String) {
    AGENT("agent"),
    CI("ci");

    companion object {
        fun fromWire(value: String?): LiveActivityKind? =
            entries.firstOrNull { it.wireValue == value?.trim()?.lowercase() }
    }
}

enum class LiveActivityPhase(val wireValue: String) {
    QUEUED("queued"),
    RUNNING("running"),
    WAITING_APPROVAL("waiting_approval"),
    IDLE("idle"),
    COMPLETED("completed"),
    PASSED("passed"),
    FAILED("failed"),
    CANCELLED("cancelled"),
    NO_BUILD("no_build");

    val isTerminal: Boolean
        get() = this == COMPLETED || this == PASSED || this == FAILED || this == CANCELLED || this == NO_BUILD

    companion object {
        fun fromWire(value: String?): LiveActivityPhase? =
            entries.firstOrNull { it.wireValue == value?.trim()?.lowercase() }
    }
}

data class LiveActivityStreamEvent(
    val activityKind: LiveActivityKind,
    val targetId: String,
    val hostId: String? = null,
    val phase: LiveActivityPhase,
    val pendingApprovals: Int = 0,
    val progressPct: Int? = null,
    val startedAtMs: Long? = null,
    val labelKind: String? = null,
)

sealed class PushSseFrame {
    data class Ready(val serverId: String?) : PushSseFrame()
    data class Alert(val event: RawPushEvent) : PushSseFrame()
    data class LiveActivity(val update: LiveActivityStreamEvent) : PushSseFrame()
    data object Comment : PushSseFrame()
}

/**
 * Pure-JVM incremental SSE frame parser for `GET /api/push/events` (standalone server & Hub).
 *
 * Parses `event: ready`, `event: live-activity`, default `message` alert payloads, and `: ping`
 * heartbeats safely; malformed or unknown frames are ignored without throwing.
 */
class PushEventsSseParser {
    private var eventName: String = "message"
    private val dataLines = ArrayList<String>()
    private var sawComment = false

    fun feedLine(rawLine: String): PushSseFrame? {
        val line = rawLine.removeSuffix("\r")
        if (line.isEmpty()) {
            return flushEvent()
        }
        if (line.startsWith(':')) {
            sawComment = true
            return null
        }
        val colonIdx = line.indexOf(':')
        val field = if (colonIdx >= 0) line.substring(0, colonIdx) else line
        val rawValue = if (colonIdx >= 0) line.substring(colonIdx + 1) else ""
        val value = if (rawValue.startsWith(' ')) rawValue.substring(1) else rawValue

        when (field) {
            "event" -> eventName = value.trim().ifEmpty { "message" }
            "data" -> dataLines.add(value)
        }
        return null
    }

    fun reset() {
        eventName = "message"
        dataLines.clear()
        sawComment = false
    }

    private fun flushEvent(): PushSseFrame? {
        val currentEvent = eventName
        val joinedData = if (dataLines.isEmpty()) null else dataLines.joinToString("\n")
        val hadComment = sawComment
        reset()

        if (joinedData == null) {
            return if (hadComment) PushSseFrame.Comment else null
        }

        val obj = try {
            Json.parseToJsonElement(joinedData).jsonObject
        } catch (_: Exception) {
            return null
        }

        return when (currentEvent) {
            "ready" -> {
                val sid = NativePushRoutingPayload.sanitizeOpaqueId(obj.str("serverId"))
                PushSseFrame.Ready(serverId = sid)
            }

            "live-activity" -> parseLiveActivity(obj)?.let { PushSseFrame.LiveActivity(it) }

            "message" -> {
                val event = RawPushEvent(
                    title = obj.str("title").orEmpty(),
                    body = obj.str("body").orEmpty(),
                    url = obj.str("url") ?: "/",
                    tag = obj.str("tag"),
                    kind = obj.str("kind"),
                    approvalId = obj.str("approvalId"),
                    sessionId = obj.str("sessionId"),
                    hostId = obj.str("hostId"),
                    watchId = obj.str("watchId"),
                    serverId = obj.str("serverId"),
                )
                PushSseFrame.Alert(event)
            }

            else -> null
        }
    }

    private fun parseLiveActivity(obj: JsonObject): LiveActivityStreamEvent? {
        val kind = LiveActivityKind.fromWire(obj.str("activityKind")) ?: return null
        val targetId = NativePushRoutingPayload.sanitizeOpaqueId(obj.str("targetId")) ?: return null
        val phase = LiveActivityPhase.fromWire(obj.str("phase")) ?: return null
        val hostId = NativePushRoutingPayload.sanitizeOpaqueId(obj.str("hostId"))
        val pending = (obj["pendingApprovals"] as? JsonPrimitive)?.intOrNull?.coerceIn(0, 999) ?: 0
        val progress = (obj["progressPct"] as? JsonPrimitive)?.intOrNull?.coerceIn(0, 100)
        val started = (obj["startedAtMs"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 }
        val labelKind = obj.str("labelKind")?.takeIf { it == "browser-help" }
        return LiveActivityStreamEvent(
            activityKind = kind,
            targetId = targetId,
            hostId = hostId,
            phase = phase,
            pendingApprovals = pending,
            progressPct = progress,
            startedAtMs = started,
            labelKind = labelKind,
        )
    }

    private fun JsonObject.str(key: String): String? {
        val p = this[key] as? JsonPrimitive ?: return null
        return if (p.isString) p.contentOrNull else null
    }
}

enum class LiveConnectionStatus {
    OFF,
    CONNECTING,
    CONNECTED,
    RECONNECTING,
    PAUSED_APP_LOCK,
    AUTH_REQUIRED,
}

/**
 * Strictly generic, memory-only live status tracker for the ForegroundService persistent
 * status notification. Never holds commands, diffs, prompts, session titles, or file paths.
 */
data class LiveConnectionUiState(
    val enabled: Boolean = false,
    val status: LiveConnectionStatus = LiveConnectionStatus.OFF,
    val pendingApprovalCount: Int = 0,
    val runningTargetCount: Int = 0,
) {
    fun persistentNotificationCopy(): Pair<String, String> = when (status) {
        LiveConnectionStatus.CONNECTED -> when {
            pendingApprovalCount > 0 -> {
                val noun = if (pendingApprovalCount == 1) "approval" else "approvals"
                "PocketAgent · Approval needed" to "$pendingApprovalCount pending $noun waiting for your decision."
            }

            runningTargetCount > 0 -> {
                val noun = if (runningTargetCount == 1) "agent" else "agents"
                "PocketAgent · Live" to "$runningTargetCount $noun running over LAN/Tailscale."
            }

            else -> "PocketAgent · Live" to "Connected for instant approval alerts."
        }

        LiveConnectionStatus.CONNECTING -> "PocketAgent · Live" to "Connecting to server…"
        LiveConnectionStatus.RECONNECTING -> "PocketAgent · Live" to "Reconnecting to server…"
        LiveConnectionStatus.PAUSED_APP_LOCK -> "PocketAgent" to "Live connection paused while locked."
        LiveConnectionStatus.AUTH_REQUIRED -> "PocketAgent" to "Sign in required for live notifications."
        LiveConnectionStatus.OFF -> "PocketAgent" to "Background live connection is off."
    }

    fun statusBadgeLabel(): String = when (status) {
        LiveConnectionStatus.OFF -> "Off"
        LiveConnectionStatus.CONNECTING -> "Connecting…"
        LiveConnectionStatus.CONNECTED -> if (pendingApprovalCount > 0) "Connected · $pendingApprovalCount pending" else "Connected"
        LiveConnectionStatus.RECONNECTING -> "Reconnecting…"
        LiveConnectionStatus.PAUSED_APP_LOCK -> "Paused (App Lock)"
        LiveConnectionStatus.AUTH_REQUIRED -> "Sign in required"
    }
}

/**
 * Pure-JVM in-memory tracker correlating `event: live-activity` updates with pending approval
 * counts and notification IDs so resolved approvals clear cleanly without leaking metadata.
 */
class LiveActivityStatusTracker {
    private val pendingByTarget = LinkedHashMap<String, Int>()
    private val runningTargets = LinkedHashSet<String>()
    private val approvalNotificationIdsByTarget = LinkedHashMap<String, MutableSet<Int>>()

    fun recordApprovalNotification(hostId: String?, sessionId: String?, notificationId: Int) {
        val key = targetKey(hostId, sessionId) ?: return
        approvalNotificationIdsByTarget.getOrPut(key) { LinkedHashSet() }.add(notificationId)
        val current = pendingByTarget[key] ?: 0
        if (current < 1) {
            pendingByTarget[key] = 1
        }
    }

    /**
     * Applies a `live-activity` SSE frame and returns notification IDs that should be
     * dismissed because the target's pending approval resolved or completed.
     */
    fun applyLiveActivity(update: LiveActivityStreamEvent): Set<Int> {
        val key = targetKey(update.hostId, update.targetId) ?: return emptySet()
        if (update.phase == LiveActivityPhase.WAITING_APPROVAL) {
            pendingByTarget[key] = maxOf(1, update.pendingApprovals)
            runningTargets.add(key)
            return emptySet()
        }

        val dismissed = if (update.pendingApprovals == 0 || update.phase.isTerminal) {
            pendingByTarget.remove(key)
            approvalNotificationIdsByTarget.remove(key).orEmpty()
        } else {
            pendingByTarget[key] = update.pendingApprovals
            emptySet()
        }

        if (update.phase == LiveActivityPhase.RUNNING || update.phase == LiveActivityPhase.QUEUED) {
            runningTargets.add(key)
        } else if (update.phase.isTerminal || update.phase == LiveActivityPhase.IDLE) {
            runningTargets.remove(key)
        }
        return dismissed
    }

    fun markNotificationDismissed(notificationId: Int) {
        val iter = approvalNotificationIdsByTarget.entries.iterator()
        while (iter.hasNext()) {
            val (key, ids) = iter.next()
            if (ids.remove(notificationId) && ids.isEmpty()) {
                iter.remove()
                pendingByTarget.remove(key)
            }
        }
    }

    fun dismissForTarget(hostId: String?, targetId: String?): Set<Int> {
        val key = targetKey(hostId, targetId) ?: return emptySet()
        pendingByTarget.remove(key)
        return approvalNotificationIdsByTarget.remove(key).orEmpty()
    }

    val pendingApprovalCount: Int
        get() = pendingByTarget.values.sum()

    val runningTargetCount: Int
        get() = runningTargets.size

    fun clear() {
        pendingByTarget.clear()
        runningTargets.clear()
        approvalNotificationIdsByTarget.clear()
    }

    private fun targetKey(hostId: String?, targetId: String?): String? {
        val safeTarget = NativePushRoutingPayload.sanitizeOpaqueId(targetId) ?: return null
        val safeHost = NativePushRoutingPayload.sanitizeOpaqueId(hostId).orEmpty()
        return "$safeHost|$safeTarget"
    }
}

// ---- PA-371 review fixes: SSE watchdog timeout & UnifiedPush/FCM client decoding ----

/**
 * Watchdog timeout & exponential reconnect policy for `PushEventsForegroundService`.
 *
 * Server and Hub `GET /api/push/events` emit `: ping` keepalive comments every 15 seconds.
 * Using a finite 45-second socket read timeout (3x heartbeat) instead of infinite (`0`) ensures
 * half-open sockets or silent Tailscale/NAT drops trigger `SocketTimeoutException` and enter
 * the reconnect/backoff loop cleanly.
 */
object PushSseConnectionPolicy {
    const val SERVER_HEARTBEAT_INTERVAL_MS: Long = 15_000L
    const val DEFAULT_READ_TIMEOUT_MS: Long = 45_000L
    const val MIN_READ_TIMEOUT_MS: Long = 1_000L
    const val INITIAL_BACKOFF_MS: Long = 2_000L
    const val MAX_BACKOFF_MS: Long = 30_000L

    fun effectiveReadTimeoutMs(overrideMs: Long? = null): Long =
        (overrideMs ?: DEFAULT_READ_TIMEOUT_MS).coerceAtLeast(MIN_READ_TIMEOUT_MS)

    fun nextBackoffMs(currentBackoffMs: Long): Long =
        (currentBackoffMs.coerceAtLeast(INITIAL_BACKOFF_MS) * 2L).coerceAtMost(MAX_BACKOFF_MS)
}

/**
 * Optional compile-time Firebase client config populated ONLY when an operator supplies
 * their own Firebase project parameters (env vars or untracked local `google-services.json`).
 * Always empty / null in default credential-free debug & FOSS builds.
 */
data class FcmClientConfig(
    val applicationId: String,
    val apiKey: String,
    val projectId: String,
    val gcmSenderId: String,
) {
    val isComplete: Boolean
        get() = applicationId.isNotBlank() &&
            apiKey.isNotBlank() &&
            projectId.isNotBlank() &&
            gcmSenderId.isNotBlank()

    companion object {
        fun fromBuildFields(
            applicationId: String?,
            apiKey: String?,
            projectId: String?,
            gcmSenderId: String?,
        ): FcmClientConfig? {
            val cfg = FcmClientConfig(
                applicationId = applicationId.orEmpty().trim(),
                apiKey = apiKey.orEmpty().trim(),
                projectId = projectId.orEmpty().trim(),
                gcmSenderId = gcmSenderId.orEmpty().trim(),
            )
            return if (cfg.isComplete) cfg else null
        }
    }
}

/**
 * Validates a UnifiedPush endpoint URL and derives a deterministic, opaque, case-safe
 * Android `deviceToken` (`up_<40 hex chars>`) suitable for `POST /api/push/native/register`.
 */
object UnifiedPushTokenFactory {
    const val MAX_ENDPOINT_URL_LENGTH: Int = 2048

    fun validateEndpointUrl(rawEndpointUrl: String?): String? {
        val trimmed = rawEndpointUrl?.trim() ?: return null
        if (trimmed.isEmpty() || trimmed.length > MAX_ENDPOINT_URL_LENGTH) return null
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (!uri.rawUserInfo.isNullOrEmpty()) return null
        val host = uri.host?.trim()?.trimEnd('.')?.lowercase() ?: return null
        if (host.isEmpty() ||
            host == "localhost" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            host.endsWith(".home.arpa") ||
            (!host.contains('.') && !host.contains(':'))
        ) {
            return null
        }
        return trimmed
    }

    fun deriveDeviceToken(rawEndpointUrl: String?): String? {
        val validUrl = validateEndpointUrl(rawEndpointUrl) ?: return null
        val digest = MessageDigest.getInstance("SHA-256").digest(validUrl.toByteArray(Charsets.UTF_8))
        val hex = buildString(40) {
            for (i in 0 until 20) {
                val b = digest[i].toInt() and 0xff
                append("0123456789abcdef"[b ushr 4])
                append("0123456789abcdef"[b and 0x0f])
            }
        }
        val token = "up_$hex"
        return if (NativePushRegistrationState.isValidAndroidDeviceToken(token)) token else null
    }
}

/**
 * Decodes incoming remote push payloads from FCM HTTP v1 (`RemoteMessage.data`) and
 * UnifiedPush distributors (`NativePushAndroidRelayEnvelope` or flat `NativePushAndroidPayload`)
 * into a [RawPushEvent] ready for [NativePushSanitizer].
 *
 * Enforces a strict 16 KiB byte cap and never throws on malformed or hostile input.
 */
object NativePushPayloadDecoder {
    const val MAX_REMOTE_PAYLOAD_BYTES: Int = 16 * 1024

    fun decodeFcmDataMap(data: Map<String, String>): RawPushEvent? {
        if (data.isEmpty()) return null
        val kind = data["kind"]?.trim()?.ifEmpty { null }
        val url = data["url"]?.trim()?.ifEmpty { null }
        val tag = data["tag"]?.trim()?.ifEmpty { null }
        val approvalId = data["approvalId"]?.trim()?.ifEmpty { null }
        val sessionId = data["sessionId"]?.trim()?.ifEmpty { null }
        val hostId = data["hostId"]?.trim()?.ifEmpty { null }
        val watchId = data["watchId"]?.trim()?.ifEmpty { null }
        val serverId = data["serverId"]?.trim()?.ifEmpty { null }
        val title = data["title"].orEmpty()
        val body = data["body"].orEmpty()

        val hasAnyRoutingField = kind != null ||
            url != null ||
            tag != null ||
            approvalId != null ||
            sessionId != null ||
            hostId != null ||
            serverId != null
        if (!hasAnyRoutingField) return null

        return RawPushEvent(
            title = title,
            body = body,
            url = url ?: "/",
            tag = tag,
            kind = kind,
            approvalId = approvalId,
            sessionId = sessionId,
            hostId = hostId,
            watchId = watchId,
            serverId = serverId,
        )
    }

    fun decodeUnifiedPushMessage(rawBytes: ByteArray): RawPushEvent? {
        if (rawBytes.isEmpty() || rawBytes.size > MAX_REMOTE_PAYLOAD_BYTES) return null
        val text = try {
            rawBytes.toString(Charsets.UTF_8)
        } catch (_: Exception) {
            return null
        }
        val root = try {
            Json.parseToJsonElement(text).jsonObject
        } catch (_: Exception) {
            return null
        }
        val nestedPayload = root["payload"] as? JsonObject
        val payloadObj = nestedPayload ?: root
        val serverId = payloadObj.str("serverId") ?: root.str("serverId")
        val tag = payloadObj.str("tag") ?: root.str("collapseKey")
        val kind = payloadObj.str("kind")
        val url = payloadObj.str("url")
        val approvalId = payloadObj.str("approvalId")
        val sessionId = payloadObj.str("sessionId")
        val hostId = payloadObj.str("hostId")
        val watchId = payloadObj.str("watchId")
        val title = payloadObj.str("title").orEmpty()
        val body = payloadObj.str("body").orEmpty()

        val hasAnyRoutingField = kind != null ||
            url != null ||
            tag != null ||
            approvalId != null ||
            sessionId != null ||
            hostId != null ||
            serverId != null
        if (!hasAnyRoutingField) return null

        return RawPushEvent(
            title = title,
            body = body,
            url = url ?: "/",
            tag = tag,
            kind = kind,
            approvalId = approvalId,
            sessionId = sessionId,
            hostId = hostId,
            watchId = watchId,
            serverId = serverId,
        )
    }

    private fun JsonObject.str(key: String): String? {
        val p = this[key] as? JsonPrimitive ?: return null
        return if (p.isString) p.contentOrNull?.trim()?.ifEmpty { null } else null
    }
}

/**
 * Pure-JVM server identity resolution for incoming remote push deliveries (FCM / UnifiedPush).
 *
 * Ensures a stale remote push from a deleted, logged-out, or detaching server is dropped
 * cleanly instead of being misattributed to another saved server's origin.
 */
object RemotePushReceiverPolicy {
    fun resolveServer(
        event: RawPushEvent,
        profiles: List<ServerProfile>,
        activeProfile: ServerProfile?,
        registeredServerUrl: String?,
        serverIdsByUrl: Map<String, String>,
        detachingServerUrls: Set<String> = emptySet(),
    ): ServerProfile? {
        val normalizedDetaching = detachingServerUrls.mapTo(LinkedHashSet()) { normalizeUrl(it) }
        val safeServerId = NativePushRoutingPayload.sanitizeOpaqueId(event.serverId)

        if (safeServerId != null) {
            val matched = NativePushServerMatcher.profileForServerId(
                serverId = safeServerId,
                profiles = profiles,
                activeProfile = activeProfile,
                serverIdsByUrl = serverIdsByUrl,
            ) ?: return null
            if (normalizeUrl(matched.urlString) in normalizedDetaching) return null
            return matched
        }

        val normalizedReg = registeredServerUrl?.let(::normalizeUrl)
        val candidate = if (normalizedReg != null) {
            profiles.firstOrNull { normalizeUrl(it.urlString) == normalizedReg }
        } else {
            activeProfile
        } ?: return null

        if (normalizeUrl(candidate.urlString) in normalizedDetaching) return null
        return candidate
    }

    private fun normalizeUrl(raw: String): String = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        raw
    }
}

/** UI state for pluggable remote push (UnifiedPush & optional build-configured FCM). */
data class RemotePushUiState(
    val unifiedPushEnabled: Boolean = false,
    val unifiedPushDistributorPackage: String? = null,
    val availableDistributors: List<Pair<String, String>> = emptyList(),
    val fcmBuildConfigured: Boolean = false,
    val fcmEnabled: Boolean = false,
    val activeProvider: RemotePushProvider = RemotePushProvider.NONE,
    val isRegisteredOnActiveServer: Boolean = false,
    val lastError: String? = null,
) {
    fun statusSummary(): String = when {
        unifiedPushEnabled && isRegisteredOnActiveServer -> "UnifiedPush registered"
        unifiedPushEnabled && lastError != null -> "UnifiedPush: $lastError"
        unifiedPushEnabled -> "UnifiedPush registering…"
        fcmEnabled && fcmBuildConfigured && isRegisteredOnActiveServer -> "FCM registered"
        fcmEnabled && fcmBuildConfigured && lastError != null -> "FCM: $lastError"
        fcmEnabled && fcmBuildConfigured -> "FCM registering…"
        else -> "Off"
    }
}
