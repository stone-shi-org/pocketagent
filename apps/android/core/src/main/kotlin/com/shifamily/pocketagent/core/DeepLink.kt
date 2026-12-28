package com.shifamily.pocketagent.core

import java.net.URI
import java.net.URLDecoder

/** High-level actions exposed via `pocketagent://` custom scheme links and shortcuts. */
enum class QuickAction(val wireName: String) {
    OPEN_AGENTS("agents"),
    OPEN_NOTES("notes"),
    QUICK_CAPTURE("quick-capture"),
    NATIVE_CAPTURE("native-capture"),
    OPEN_INK_NOTEBOOK("ink"),
    VOICE_ASSIST("voice"),
    VOICE_MODE("voice-mode"),
    OPEN_DAILY_NOTE("daily-note"),
    OPEN_INBOX("inbox"),
    SCAN_DOCUMENT("scan-document"),
    MEETING_RECORDER("meeting-recorder"),
}

/** Optional follow-up UI action dispatched alongside a `pocketagent:navigate` event. */
enum class DeepLinkAction(val wireName: String) {
    QUICK_CAPTURE("quick-capture"),
    NATIVE_CAPTURE("native-capture"),
    VOICE_ASSIST("voice"),
    VOICE_MODE("voice-mode"),
    OPEN_DAILY_NOTE("daily-note"),
    OPEN_INBOX("inbox"),
    SCAN_DOCUMENT("scan-document"),
    MEETING_RECORDER("meeting-recorder"),
    APPROVAL_OPEN("approval-open"),
    APPROVAL_REVIEW_ALLOW("approval-review-allow"),
    APPROVAL_REVIEW_DENY("approval-review-deny"),
}

/**
 * Parsed representation of `pocketagent://` custom URL scheme links.
 *
 * Deep links never auto-connect to an untrusted URL without explicit user confirmation:
 * [PrefillServer] and [PairServer] open onboarding with the normalized URL ready for
 * a live `/health` probe and explicit review.
 */
sealed class PocketAgentDeepLink {
    data class PrefillServer(val urlString: String, val name: String?) : PocketAgentDeepLink()
    data class PairServer(val urlString: String, val name: String?) : PocketAgentDeepLink()
    data class HandoffRoute(val payload: RouteHandoffQRPayload) : PocketAgentDeepLink()
    data object OpenSwitcher : PocketAgentDeepLink()
    data class OpenRoute(val rawRoute: String, val hostId: String?) : PocketAgentDeepLink()
    data class OpenSpotlightTarget(val target: AppSearchLaunchTarget) : PocketAgentDeepLink()
    data class OpenDiffViewer(val request: DiffViewerOpenRequest) : PocketAgentDeepLink()
    data class OpenPdfAnnotator(val request: PdfAnnotatorOpenRequest) : PocketAgentDeepLink()
    data class RunQuickAction(
        val action: QuickAction,
        val hostId: String?,
        val vaultId: String? = null,
    ) : PocketAgentDeepLink()

    companion object {
        private val opaqueIdRegex = Regex("^[A-Za-z0-9_.:-]{1,128}$")
        private val forbiddenPairQueryParams = setOf(
            "token",
            "secret",
            "password",
            "passwd",
            "apikey",
            "api_key",
            "auth",
            "authorization",
            "cookie",
            "session",
            "sid",
            "code",
        )

        fun parse(rawUri: String?): PocketAgentDeepLink? {
            if (rawUri.isNullOrBlank()) return null
            val uri = try {
                URI(rawUri.trim())
            } catch (_: Exception) {
                return null
            }
            if (!uri.scheme.equals("pocketagent", ignoreCase = true)) return null
            val host = (uri.host ?: "").lowercase()
            val queryParams = parseQueryParams(uri.rawQuery)
            val hostParam = queryParams["host"]?.takeIf { opaqueIdRegex.matches(it) }
            val vaultParam = queryParams["vault"]?.takeIf { opaqueIdRegex.matches(it) }

            return when (host) {
                "switch", "servers" -> OpenSwitcher
                "agents", "approvals" -> RunQuickAction(QuickAction.OPEN_AGENTS, hostParam)
                "notes" -> {
                    val rawPath = uri.rawPath.orEmpty().trim('/')
                    if (rawPath.isEmpty()) {
                        RunQuickAction(QuickAction.OPEN_NOTES, hostParam, vaultParam)
                    } else {
                        val safeRoute = DeepLinkRouter.normalizeHashRoute("#/notes/$rawPath") ?: return null
                        OpenRoute(rawRoute = safeRoute, hostId = hostParam)
                    }
                }
                "quick-capture", "capture" -> RunQuickAction(QuickAction.QUICK_CAPTURE, hostParam, vaultParam)
                "native-capture", "nativecapture" -> RunQuickAction(QuickAction.NATIVE_CAPTURE, hostParam, vaultParam)
                "ink", "notebook" -> RunQuickAction(QuickAction.OPEN_INK_NOTEBOOK, hostParam, vaultParam)
                "voice", "voice-assist" -> RunQuickAction(QuickAction.VOICE_ASSIST, hostParam)
                "voice-mode", "voicemode" -> RunQuickAction(QuickAction.VOICE_MODE, hostParam)
                "daily-note", "daily" -> RunQuickAction(QuickAction.OPEN_DAILY_NOTE, hostParam, vaultParam)
                "inbox", "attention", "attention-inbox" -> RunQuickAction(QuickAction.OPEN_INBOX, hostParam)
                "scan-document", "scandocument", "scan" -> RunQuickAction(QuickAction.SCAN_DOCUMENT, hostParam, vaultParam)
                "meeting-recorder", "meetingrecorder", "record-meeting", "meeting" ->
                    RunQuickAction(QuickAction.MEETING_RECORDER, hostParam, vaultParam)
                "diff", "diff-viewer" -> {
                    val req = DiffViewerRequestValidator.fromDeepLinkParams(queryParams) ?: return null
                    OpenDiffViewer(req)
                }
                "pdf-annotate", "pdf-ink", "pdf" -> {
                    val req = PdfAnnotatorRequestValidator.fromDeepLinkParams(queryParams) ?: return null
                    OpenPdfAnnotator(req)
                }
                AppSearchConstants.DEEP_LINK_HOST -> {
                    val target = AppSearchDomain.parseDeepLinkUri(rawUri) ?: return null
                    OpenSpotlightTarget(target)
                }

                "pair" -> parsePair(rawUri)
                "handoff" -> parseHandoff(rawUri)
                "connect", "add" -> parsePrefill(queryParams)
                "open" -> {
                    val rawRoute = queryParams["route"]
                    if (rawRoute != null) {
                        val shorthand = parseQuickActionShorthand(rawRoute)
                        if (shorthand != null) {
                            RunQuickAction(shorthand, hostParam)
                        } else {
                            val safeRoute = DeepLinkRouteNormalizer.normalizeSafeHashRoute(rawRoute)
                                ?: return null
                            OpenRoute(rawRoute = safeRoute, hostId = hostParam)
                        }
                    } else {
                        parsePrefill(queryParams) ?: OpenSwitcher
                    }
                }

                else -> null
            }
        }

        private fun parsePrefill(queryParams: Map<String, String>): PrefillServer? {
            val rawUrl = queryParams["url"] ?: return null
            val normalized = try {
                ServerURLNormalizer.normalize(rawUrl)
            } catch (_: ServerURLValidationError) {
                return null
            }
            val name = queryParams["name"]?.trim()?.take(80)?.ifEmpty { null }
            return PrefillServer(urlString = normalized, name = name)
        }

        private fun parsePair(rawUri: String): PairServer? {
            // Zero-secret QR pairing invariant (PA-384 / PA-357): delegate strictly to QRPairingParser
            // so fragments, userinfo, non-origin paths, disallowed/duplicate keys, and secret patterns
            // are rejected identically across QR scans and deep links.
            val parsed = QRPairingParser.parse(rawUri).getOrNull() ?: return null
            return PairServer(urlString = parsed.normalizedUrlString, name = parsed.name)
        }

        private fun parseHandoff(rawUri: String): HandoffRoute? {
            // Zero-secret cross-device route handoff invariant (PA-410 / iOS PA-397):
            // delegate strictly to RouteHandoffQRParser so tokens, cookies, prompts, fragments,
            // /code/ paths, and disallowed query params are rejected uniformly.
            val parsed = RouteHandoffQRParser.parse(rawUri).getOrNull() ?: return null
            return HandoffRoute(payload = parsed)
        }

        private fun parseQuickActionShorthand(raw: String): QuickAction? = when (raw.lowercase()) {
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

        private fun parseQueryParams(rawQuery: String?): Map<String, String> {
            if (rawQuery.isNullOrBlank()) return emptyMap()
            val result = LinkedHashMap<String, String>()
            for (pair in rawQuery.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
                val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
                val key = decodeComponent(rawKey).trim()
                val value = decodeComponent(rawVal).trim()
                if (key.isNotEmpty() && value.isNotEmpty() && key !in result) {
                    result[key] = value
                }
            }
            return result
        }

        private fun decodeComponent(value: String): String = try {
            URLDecoder.decode(value, Charsets.UTF_8.name())
        } catch (_: Exception) {
            value
        }
    }
}

object DeepLinkRouteNormalizer {
    private const val MAX_ROUTE_LENGTH = 512

    fun normalizeSafeHashRoute(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_ROUTE_LENGTH) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\\' }) return null
        val route = when {
            trimmed.startsWith("/#/") -> trimmed.substring(1)
            trimmed.startsWith("#/") -> trimmed
            trimmed.startsWith("/") && !trimmed.startsWith("//") -> "#$trimmed"
            else -> return null
        }
        if (route.startsWith("#//")) return null
        val pathPart = route.substring(1).substringBefore('?')
        if (pathPart.split('/').any { it == ".." }) return null
        return route
    }
}
