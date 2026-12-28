package com.shifamily.pocketagent.core

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/**
 * Active server context used to map `pocketagent://` links and notification taps
 * onto PocketAgent's exact hash routes (`apps/web/src/hooks/useHashRoute.ts`).
 */
data class DeepLinkContext(
    val serverKind: ServerKind,
    val defaultHostId: String? = null,
    val lastInkBreakoutHash: String? = null,
    val lastNotesHash: String? = null,
    val defaultVaultId: String? = null,
)

/** Resolved in-app hash navigation emitted by [DeepLinkRouter]. */
data class ResolvedRoute(
    /** Canonical PocketAgent hash route starting with `#/` (or empty when preserving current route). */
    val hashRoute: String,
    val action: DeepLinkAction? = null,
    val prefersAdjacentWindowOnLargeScreen: Boolean = false,
)

/**
 * Maps `pocketagent://` links, `pocketagent://open?route=...`, quick actions, and
 * notification URLs onto the exact relative `#/...` hash routes parsed by
 * `apps/web/src/hooks/useHashRoute.ts`.
 *
 * Canonical breakout routes are `#/breakout/notes/<vaultId>` and `#/breakout/ink/<vaultId>`.
 * Legacy shorthand prefixes (`#/notes-breakout/`, `#/ink-breakout/`) are normalized to the
 * canonical form. Rejects external schemes, protocol-relative URLs, path traversal (`..`),
 * backslashes, and control characters.
 */
object DeepLinkRouter {
    private const val MAX_ROUTE_LENGTH = 512

    fun resolve(
        action: QuickAction,
        context: DeepLinkContext,
        hostId: String? = null,
    ): ResolvedRoute {
        val safeHost = sanitizeHostId(hostId)
        val hostPrefix = safeHost?.let { "#/h/${encodePathSegment(it)}" }

        return when (action) {
            QuickAction.OPEN_AGENTS -> when {
                hostPrefix != null -> ResolvedRoute(hashRoute = "$hostPrefix/agents")
                context.serverKind == ServerKind.HUB -> ResolvedRoute(hashRoute = "#/hub/agents")
                else -> ResolvedRoute(hashRoute = "#/agents")
            }

            QuickAction.OPEN_NOTES -> {
                val safeVault = sanitizeHostId(context.defaultVaultId)
                val cachedNotes = context.lastNotesHash?.let { normalizeHashRoute(it) }
                when {
                    safeVault != null -> {
                        val encodedVault = encodePathSegment(safeVault)
                        val hash = if (hostPrefix != null) "$hostPrefix/notes/$encodedVault" else "#/notes/$encodedVault"
                        ResolvedRoute(hashRoute = hash)
                    }

                    cachedNotes != null && isNotesHash(cachedNotes) -> {
                        val hash = if (hostPrefix != null) {
                            val stripped = stripHostPrefix(cachedNotes)
                            "$hostPrefix${stripped.drop(1)}"
                        } else {
                            cachedNotes
                        }
                        ResolvedRoute(hashRoute = hash)
                    }

                    hostPrefix == null && context.serverKind == ServerKind.HUB -> {
                        ResolvedRoute(hashRoute = "#/hub/notes")
                    }

                    else -> {
                        val hash = if (hostPrefix != null) "$hostPrefix/notes" else "#/notes"
                        ResolvedRoute(hashRoute = hash)
                    }
                }
            }

            QuickAction.QUICK_CAPTURE -> ResolvedRoute(
                hashRoute = hostPrefix ?: "#/",
                action = DeepLinkAction.QUICK_CAPTURE,
            )

            QuickAction.NATIVE_CAPTURE -> ResolvedRoute(
                hashRoute = hostPrefix ?: "#/",
                action = DeepLinkAction.NATIVE_CAPTURE,
            )

            QuickAction.OPEN_INK_NOTEBOOK -> {
                val cachedInk = context.lastInkBreakoutHash?.let { normalizeHashRoute(it) }
                val safeVault = sanitizeHostId(context.defaultVaultId)
                when {
                    cachedInk != null && isInkBreakoutHash(cachedInk) -> {
                        val hash = if (hostPrefix != null) {
                            val stripped = stripHostPrefix(cachedInk)
                            "$hostPrefix${stripped.drop(1)}"
                        } else {
                            cachedInk
                        }
                        ResolvedRoute(hashRoute = hash, prefersAdjacentWindowOnLargeScreen = true)
                    }

                    safeVault != null -> {
                        val encodedVault = encodePathSegment(safeVault)
                        val hash = if (hostPrefix != null) {
                            "$hostPrefix/breakout/ink/$encodedVault"
                        } else {
                            "#/breakout/ink/$encodedVault"
                        }
                        ResolvedRoute(hashRoute = hash, prefersAdjacentWindowOnLargeScreen = true)
                    }

                    else -> ResolvedRoute(
                        hashRoute = hostPrefix ?: "#/",
                        prefersAdjacentWindowOnLargeScreen = false,
                    )
                }
            }

            QuickAction.VOICE_ASSIST -> ResolvedRoute(
                hashRoute = hostPrefix ?: "#/",
                action = DeepLinkAction.VOICE_ASSIST,
            )

            QuickAction.VOICE_MODE -> ResolvedRoute(
                hashRoute = "",
                action = DeepLinkAction.VOICE_MODE,
            )

            QuickAction.OPEN_DAILY_NOTE -> {
                val safeVault = sanitizeHostId(context.defaultVaultId)
                val hash = if (safeVault != null) {
                    val encodedVault = encodePathSegment(safeVault)
                    if (hostPrefix != null) {
                        "$hostPrefix/notes/$encodedVault?date=today"
                    } else {
                        "#/notes/$encodedVault?date=today"
                    }
                } else {
                    hostPrefix ?: "#/"
                }
                ResolvedRoute(hashRoute = hash, action = DeepLinkAction.OPEN_DAILY_NOTE)
            }

            QuickAction.OPEN_INBOX -> {
                val hash = when {
                    hostPrefix != null -> "$hostPrefix/agents"
                    context.serverKind == ServerKind.HUB -> "#/hub/agents"
                    else -> "#/agents"
                }
                ResolvedRoute(hashRoute = hash, action = DeepLinkAction.OPEN_INBOX)
            }

            QuickAction.SCAN_DOCUMENT -> ResolvedRoute(
                hashRoute = hostPrefix ?: "#/",
                action = DeepLinkAction.SCAN_DOCUMENT,
            )

            QuickAction.MEETING_RECORDER -> ResolvedRoute(
                hashRoute = hostPrefix ?: "#/",
                action = DeepLinkAction.MEETING_RECORDER,
            )
        }
    }

    fun resolve(
        rawRoute: String,
        context: DeepLinkContext,
        hostId: String? = null,
    ): ResolvedRoute? {
        val trimmed = rawRoute.trim()
        if (trimmed.isEmpty()) return null

        val shorthand = when (trimmed.lowercase()) {
            "agents", "approvals" -> QuickAction.OPEN_AGENTS
            "notes" -> QuickAction.OPEN_NOTES
            "quick-capture", "quickcapture", "capture" -> QuickAction.QUICK_CAPTURE
            "native-capture", "nativecapture" -> QuickAction.NATIVE_CAPTURE
            "ink", "ink-notebook", "notebook" -> QuickAction.OPEN_INK_NOTEBOOK
            "voice", "voice-assist" -> QuickAction.VOICE_ASSIST
            "voice-mode", "voicemode" -> QuickAction.VOICE_MODE
            "daily-note", "daily" -> QuickAction.OPEN_DAILY_NOTE
            "inbox", "attention", "attention-inbox" -> QuickAction.OPEN_INBOX
            "scan-document", "scandocument", "scan" -> QuickAction.SCAN_DOCUMENT
            "meeting-recorder", "meetingrecorder", "record-meeting", "meeting" -> QuickAction.MEETING_RECORDER
            else -> null
        }
        if (shorthand != null) {
            return resolve(action = shorthand, context = context, hostId = hostId)
        }

        val normalized = normalizeHashRoute(trimmed) ?: return null
        val safeHost = sanitizeHostId(hostId)
        val defaultHost = sanitizeHostId(context.defaultHostId)

        val finalHash = when {
            safeHost != null && !hasHostPrefix(normalized) && !isHubGlobalHash(normalized) -> {
                val encoded = encodePathSegment(safeHost)
                if (normalized == "#/") "#/h/$encoded" else "#/h/$encoded${normalized.drop(1)}"
            }

            normalized == "#/agents" && safeHost == null && context.serverKind == ServerKind.HUB -> {
                if (defaultHost != null) "#/h/${encodePathSegment(defaultHost)}/agents" else "#/hub/agents"
            }

            else -> normalized
        }

        return ResolvedRoute(
            hashRoute = finalHash,
            prefersAdjacentWindowOnLargeScreen = isBreakoutHash(finalHash),
        )
    }

    fun resolve(deepLink: PocketAgentDeepLink, context: DeepLinkContext): ResolvedRoute? = when (deepLink) {
        is PocketAgentDeepLink.OpenRoute -> resolve(rawRoute = deepLink.rawRoute, context = context, hostId = deepLink.hostId)
        is PocketAgentDeepLink.OpenSpotlightTarget -> ResolvedRoute(
            hashRoute = deepLink.target.route,
            prefersAdjacentWindowOnLargeScreen = isBreakoutHash(deepLink.target.route),
        )
        is PocketAgentDeepLink.RunQuickAction -> resolve(action = deepLink.action, context = context, hostId = deepLink.hostId)
        PocketAgentDeepLink.OpenSwitcher,
        is PocketAgentDeepLink.PrefillServer,
        is PocketAgentDeepLink.PairServer,
        is PocketAgentDeepLink.HandoffRoute,
        is PocketAgentDeepLink.OpenDiffViewer,
        is PocketAgentDeepLink.OpenPdfAnnotator,
        -> null
    }

    fun resolveUri(rawUri: String?, context: DeepLinkContext): ResolvedRoute? {
        val parsed = PocketAgentDeepLink.parse(rawUri) ?: return null
        return resolve(parsed, context)
    }

    /**
     * Normalizes a raw route (`#/agents`, `/#/agents`, `/agents`, `s/123`) into a safe
     * canonical `#/...` hash route, rejecting external schemes, protocol-relative paths,
     * control characters, backslashes, and `..` path traversal.
     */
    fun normalizeHashRoute(raw: String): String? {
        var value = raw.trim()
        if (value.isEmpty() || value.length > MAX_ROUTE_LENGTH) return null
        if (value.any { it.code < 0x20 || it.code == 0x7f || it == '\\' }) return null

        if (value.startsWith("/#")) {
            value = value.drop(1)
        }
        if (value.startsWith("//")) return null

        value = when {
            value.startsWith("#") -> {
                val tail = value.drop(1)
                if (tail.startsWith("//")) return null
                if (!tail.startsWith("/")) {
                    val head = tail.takeWhile { it != '/' && it != '?' && it != '#' }
                    if (head.contains(':')) return null
                    if (tail.isEmpty()) "/" else "/$tail"
                } else {
                    tail
                }
            }

            value.startsWith("/") -> value

            else -> {
                val head = value.takeWhile { it != '/' && it != '?' && it != '#' }
                if (head.contains(':')) return null
                "/$value"
            }
        }

        val qIdx = value.indexOf('?')
        val pathPart = if (qIdx >= 0) value.substring(0, qIdx) else value
        val queryPart = if (qIdx >= 0) value.substring(qIdx) else ""

        if (pathPart.split('/').any { it == ".." }) return null

        val canonicalPath = canonicalizeBreakoutPath(pathPart)
        val result = "#$canonicalPath$queryPart"
        if (result.length > MAX_ROUTE_LENGTH || result.startsWith("#//")) return null
        return result
    }

    /** Combines a normalized server base URL with a canonical `#/...` hash route or `/code/` path. */
    fun buildUrl(baseUrlString: String, hashOrPath: String): String? {
        val normalizedBase = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val trimmed = hashOrPath.trim()
        if (trimmed.isEmpty() ||
            trimmed.length > MAX_ROUTE_LENGTH ||
            trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\\' } ||
            trimmed.startsWith("//")
        ) {
            return null
        }
        if (trimmed == "/code" || trimmed.startsWith("/code/")) {
            val pathPart = trimmed.substringBefore('?').substringBefore('#')
            if (pathPart.split('/').any { it == ".." }) return null
            return "$normalizedBase$trimmed"
        }
        val hash = normalizeHashRoute(trimmed) ?: return null
        return "$normalizedBase/$hash"
    }

    /** Extracts a safe `#/...` hash route from a relative or same-origin URL (e.g. notification payload). */
    fun extractHashRoute(urlString: String, allowedOrigin: Origin?): String? {
        val trimmed = urlString.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("#") || trimmed.startsWith("/#") || trimmed.startsWith("/")) {
            return normalizeHashRoute(trimmed)
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUri(uri) ?: return null
        if (allowedOrigin != null && origin != allowedOrigin) return null
        val fragment = uri.rawFragment
        return if (!fragment.isNullOrEmpty()) {
            normalizeHashRoute("#$fragment")
        } else {
            "#/"
        }
    }

    fun isBreakoutHash(hash: String): Boolean {
        val stripped = stripHostPrefix(hash)
        val path = stripped.substringBefore('?')
        return path.startsWith("#/breakout/notes/") ||
            path.startsWith("#/breakout/ink/") ||
            path.startsWith("#/notes-breakout/") ||
            path.startsWith("#/ink-breakout/")
    }

    fun isInkBreakoutHash(hash: String): Boolean {
        val stripped = stripHostPrefix(hash)
        val path = stripped.substringBefore('?')
        return path.startsWith("#/breakout/ink/") || path.startsWith("#/ink-breakout/")
    }

    fun isNotesHash(hash: String): Boolean {
        val stripped = stripHostPrefix(hash)
        val path = stripped.substringBefore('?')
        return path.startsWith("#/notes/") || path == "#/hub/notes" || path.startsWith("#/hub/notes/")
    }

    fun extractVaultId(hash: String): String? {
        val stripped = stripHostPrefix(hash)
        val path = stripped.substringBefore('?')
        val prefix = when {
            path.startsWith("#/notes/") -> "#/notes/"
            path.startsWith("#/breakout/notes/") -> "#/breakout/notes/"
            path.startsWith("#/breakout/ink/") -> "#/breakout/ink/"
            else -> return null
        }
        val raw = path.removePrefix(prefix).substringBefore('/')
        if (raw.isEmpty()) return null
        val decoded = try {
            URLDecoder.decode(raw, Charsets.UTF_8.name())
        } catch (_: Exception) {
            raw
        }
        return sanitizeHostId(decoded)
    }

    fun extractHostId(hash: String): String? {
        if (!hash.startsWith("#/h/")) return null
        val after = hash.drop(4)
        val rawId = after.takeWhile { it != '/' && it != '?' }
        if (rawId.isEmpty()) return null
        val decoded = try {
            URLDecoder.decode(rawId, Charsets.UTF_8.name())
        } catch (_: Exception) {
            rawId
        }
        return sanitizeHostId(decoded)
    }

    fun isHubGlobalHash(hash: String): Boolean {
        val path = hash.substringBefore('?')
        return path == "#/hub" || path.startsWith("#/hub/")
    }

    private fun hasHostPrefix(hash: String): Boolean = extractHostId(hash) != null

    private fun stripHostPrefix(hash: String): String {
        if (!hash.startsWith("#/h/")) return hash
        val after = hash.drop(4)
        val slash = after.indexOf('/')
        return if (slash >= 0) "#${after.substring(slash)}" else "#/"
    }

    private fun canonicalizeBreakoutPath(path: String): String {
        if (path.startsWith("/notes-breakout/")) {
            return "/breakout/notes/" + path.removePrefix("/notes-breakout/")
        }
        if (path.startsWith("/ink-breakout/")) {
            return "/breakout/ink/" + path.removePrefix("/ink-breakout/")
        }
        if (path.startsWith("/h/")) {
            val after = path.removePrefix("/h/")
            val slash = after.indexOf('/')
            if (slash >= 0) {
                val hostSeg = after.substring(0, slash)
                val rest = after.substring(slash)
                if (rest.startsWith("/notes-breakout/")) {
                    return "/h/$hostSeg/breakout/notes/" + rest.removePrefix("/notes-breakout/")
                }
                if (rest.startsWith("/ink-breakout/")) {
                    return "/h/$hostSeg/breakout/ink/" + rest.removePrefix("/ink-breakout/")
                }
            }
        }
        return path
    }

    private fun sanitizeHostId(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            trimmed == "." ||
            trimmed == ".." ||
            trimmed.contains('/') ||
            trimmed.contains('\\') ||
            trimmed.contains('?') ||
            trimmed.contains('#') ||
            trimmed.any { it.code < 0x20 || it.code == 0x7f }
        ) {
            return null
        }
        return trimmed
    }

    private fun encodePathSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}

/** Per-server last-visited route hints (non-sensitive route IDs only, never note text or secrets). */
data class LastRouteSnapshot(
    val lastInkBreakoutHash: String? = null,
    val lastNotesHash: String? = null,
    val defaultVaultId: String? = null,
    val lastHostId: String? = null,
)

/**
 * In-memory (or persistence-backed) store tracking per-server last-visited Ink/Notes/Host routes
 * so `pocketagent://ink`, `pocketagent://notes`, and `pocketagent://daily-note` route accurately.
 */
class LastRouteStore {
    private val lock = Any()
    private val byProfileId = LinkedHashMap<String, LastRouteSnapshot>()

    fun snapshot(profileId: String): LastRouteSnapshot = synchronized(lock) {
        byProfileId[profileId] ?: LastRouteSnapshot()
    }

    fun contextFor(profile: ServerProfile): DeepLinkContext {
        val snap = snapshot(profile.id)
        return DeepLinkContext(
            serverKind = profile.kind,
            defaultHostId = snap.lastHostId,
            lastInkBreakoutHash = snap.lastInkBreakoutHash,
            lastNotesHash = snap.lastNotesHash,
            defaultVaultId = snap.defaultVaultId,
        )
    }

    fun recordUrl(urlString: String?, profileId: String) {
        if (urlString.isNullOrBlank()) return
        val fragment = try {
            URI(urlString).rawFragment
        } catch (_: Exception) {
            null
        } ?: return
        if (fragment.isEmpty()) return
        val normalized = DeepLinkRouter.normalizeHashRoute("#$fragment") ?: return

        synchronized(lock) {
            val current = byProfileId[profileId] ?: LastRouteSnapshot()
            val nextInk = if (DeepLinkRouter.isInkBreakoutHash(normalized)) normalized else current.lastInkBreakoutHash
            val nextNotes = if (DeepLinkRouter.isNotesHash(normalized)) normalized else current.lastNotesHash
            val nextVault = DeepLinkRouter.extractVaultId(normalized) ?: current.defaultVaultId
            val nextHost = DeepLinkRouter.extractHostId(normalized) ?: current.lastHostId
            byProfileId[profileId] = LastRouteSnapshot(
                lastInkBreakoutHash = nextInk,
                lastNotesHash = nextNotes,
                defaultVaultId = nextVault,
                lastHostId = nextHost,
            )
        }
    }

    fun clear(profileId: String) = synchronized(lock) {
        byProfileId.remove(profileId)
    }
}
