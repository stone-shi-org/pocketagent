package com.shifamily.pocketagent.core

import java.net.URI

/** Payload describing a validated multi-window / breakout launch request. */
data class WindowLaunchRequest(
    val profileId: String,
    val urlString: String,
    val isBreakout: Boolean,
)

/** Outcome of classifying a `window.open`, `target="_blank"`, or bridge `openWindow()` URL. */
sealed class NewWindowRoutingDecision {
    /** Launch an adjacent Split-Screen activity (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK`). */
    data class OpenAdjacentWindow(val urlString: String, val isBreakout: Boolean) : NewWindowRoutingDecision()

    /** Present a dismissible in-app modal WebView sheet (phones / closed foldables for breakouts or artifacts). */
    data class PresentInAppSheet(val urlString: String) : NewWindowRoutingDecision()

    /** Navigate in place inside the current WebView. */
    data class NavigateInPlace(val urlString: String) : NewWindowRoutingDecision()

    /** Open an external `http(s)` URL in Chrome Custom Tabs. */
    data class OpenCustomTab(val urlString: String) : NewWindowRoutingDecision()

    /** Hand off `mailto:` / `tel:` to the Android system chooser. */
    data class OpenSystemUrl(val urlString: String) : NewWindowRoutingDecision()

    /** Drop unsafe or unsupported URLs (`javascript:`, `file:`, `intent:`, malformed). */
    data object Ignore : NewWindowRoutingDecision()
}

/** Pure JVM routing policy for `window.open`, `target="_blank"`, and bridge `openWindow`. */
object URLRoutingPolicy {
    fun isBreakoutOrMultiWindowUrl(urlString: String): Boolean {
        val uri = parseUri(urlString) ?: return false
        val path = uri.rawPath.orEmpty()
        if (path == "/code" || path.startsWith("/code/")) return true
        val fragment = uri.rawFragment
        if (!fragment.isNullOrEmpty()) {
            val hash = if (fragment.startsWith("#")) fragment else "#$fragment"
            if (DeepLinkRouter.isBreakoutHash(hash)) return true
            if (DeepLinkRouter.extractHostId(hash) != null) return true
        }
        return false
    }

    /**
     * True when `urlString` points at the PocketAgent SPA entry (`/` or empty path,
     * no pre-fragment query) with a safe `#/...` hash route fragment.
     *
     * Raw artifacts (`/api/sessions/.../artifacts/...`), `/code/`, `/embed/`, bare root `/`
     * without a fragment, and anchor fragments like `#top` return `false` so phones present
     * them in a dismissible in-app sheet rather than replacing the SPA.
     */
    fun isAppHashRoute(urlString: String): Boolean {
        val uri = parseUri(urlString) ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val path = uri.rawPath.orEmpty()
        if (path.isNotEmpty() && path != "/") return false
        if (!uri.rawQuery.isNullOrEmpty()) return false
        val fragment = uri.rawFragment ?: return false
        if (!fragment.startsWith("/")) return false
        return DeepLinkRouter.normalizeHashRoute("#$fragment") != null
    }

    fun classifyNewWindow(
        urlString: String,
        originGuard: OriginGuard?,
        supportsMultiWindow: Boolean,
    ): NewWindowRoutingDecision {
        val trimmed = urlString.trim()
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
            return NewWindowRoutingDecision.Ignore
        }
        val uri = parseUri(trimmed) ?: return NewWindowRoutingDecision.Ignore
        val scheme = uri.scheme?.lowercase() ?: return NewWindowRoutingDecision.Ignore

        if (scheme == "mailto" || scheme == "tel") {
            return NewWindowRoutingDecision.OpenSystemUrl(trimmed)
        }
        if (scheme != "http" && scheme != "https") {
            return NewWindowRoutingDecision.Ignore
        }

        if (originGuard != null && originGuard.isSameOriginNavigation(trimmed)) {
            val isBreakout = isBreakoutOrMultiWindowUrl(trimmed)
            if (supportsMultiWindow) {
                return NewWindowRoutingDecision.OpenAdjacentWindow(trimmed, isBreakout = isBreakout)
            }
            if (isAppHashRoute(trimmed) && !isBreakout) {
                return NewWindowRoutingDecision.NavigateInPlace(trimmed)
            }
            return NewWindowRoutingDecision.PresentInAppSheet(trimmed)
        }

        return NewWindowRoutingDecision.OpenCustomTab(trimmed)
    }

    fun classifyExternalLink(
        urlString: String,
        originGuard: OriginGuard?,
    ): NewWindowRoutingDecision {
        val trimmed = urlString.trim()
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
            return NewWindowRoutingDecision.Ignore
        }
        val uri = parseUri(trimmed) ?: return NewWindowRoutingDecision.Ignore
        val scheme = uri.scheme?.lowercase() ?: return NewWindowRoutingDecision.Ignore

        if (scheme == "mailto" || scheme == "tel") {
            return NewWindowRoutingDecision.OpenSystemUrl(trimmed)
        }
        if (scheme != "http" && scheme != "https") {
            return NewWindowRoutingDecision.Ignore
        }
        if (originGuard != null && originGuard.isSameOriginNavigation(trimmed)) {
            return NewWindowRoutingDecision.NavigateInPlace(trimmed)
        }
        return NewWindowRoutingDecision.OpenCustomTab(trimmed)
    }

    /** Resolves a `hashOrUrl` passed to `nativeBridge.openWindow(...)` strictly within `originGuard`. */
    fun resolveBridgeWindowUrl(
        hashOrUrl: String,
        profile: ServerProfile,
        originGuard: OriginGuard?,
    ): String? {
        val trimmed = hashOrUrl.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)
        ) {
            return if (originGuard?.isSameOriginNavigation(trimmed) == true) trimmed else null
        }
        val built = DeepLinkRouter.buildUrl(baseUrlString = profile.urlString, hashOrPath = trimmed)
            ?: return null
        return if (originGuard?.isSameOriginNavigation(built) == true) built else null
    }

    private fun parseUri(raw: String): URI? = try {
        URI(raw)
    } catch (_: Exception) {
        null
    }
}
